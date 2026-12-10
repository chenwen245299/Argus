use tauri::{Emitter, Manager, State};

use crate::models::{
    AgentMessage, AiModel, AiProviderInfo, AiProviderInput, AiSettingsInfo, AppSettings,
    ArxivConfig, ArxivInbox,
    ArxivPaper, ArxivScheduleStatus, Canvas, CanvasIndexEntry, CanvasSettings, ChatMessage,
    Collection, CollectionsFile, Highlight, ImportResult, LibraryConfig, NodePosition, Note,
    PaperIndexEntry, PaperMeta, PaperStatus,
    RagSettings, ReadingState, SearchHit, SuggestedEdge, VectorStoreInfo,
};
use crate::LibraryRoot;
use crate::{
    ai_manager, ai_summary, annotations, arxiv, arxiv_scheduler, balance, canvas,
    canvas_enhance, collections, copilot, deepseek, ebook, extraction, library, llm, media,
    metadata, models, paper, rag,
    search, sections, security_bookmark, settings, snippets, url_import, watcher, writing,
};
#[tauri::command]
pub async fn get_update_release_notes(
    current_version: String,
    target_version: String,
) -> Result<Vec<crate::update_notes::ReleaseNote>, String> {
    crate::update_notes::fetch(&current_version, &target_version).await
}

// ── Library management ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn pick_library_folder(app: tauri::AppHandle) -> Result<String, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = tokio::sync::oneshot::channel::<Option<tauri_plugin_dialog::FilePath>>();

    app.dialog().file().pick_folder(move |result| {
        let _ = tx.send(result);
    });

    match rx.await.map_err(|e| e.to_string())? {
        Some(path) => Ok(path.to_string()),
        None => Err("cancelled".to_string()),
    }
}

#[tauri::command]
pub async fn open_library(
    root: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<LibraryConfig, String> {
    let config = library::open_library(&root)?;

    // Clean up stale temp directories left by *interrupted* imports — but only
    // ones that never finished writing their meta.json. A completed import that
    // simply didn't get renamed (e.g. the app closed, or metadata fetch failed
    // before `rename_paper_folder` ran) still holds the user's PDF and notes, so
    // it must be preserved rather than deleted.
    remove_interrupted_imports(&root);

    let changed = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        let changed = guard.as_deref() != Some(root.as_str());
        *guard = Some(root.clone());
        changed
    };

    persist_library_path(&app, &root);
    security_bookmark::persist_library_bookmark(&app, &root);

    // Notify secondary windows (e.g. the "智能问答" library-chat window) that the
    // active library changed, so they can reload per-library data instead of
    // showing / persisting stale data against the wrong library. Every window
    // opens the current library when it starts; that is not a change, and
    // announcing it stopped library-chat answers mid-stream.
    if changed {
        let _ = app.emit("library-changed", root.clone());
    }

    // Track current root for token usage recording.
    crate::token_usage::set_root(&root);

    // Pick up edits synced in from another machine while this one sits open.
    watcher::watch(&app, &root);

    // Update scheduler enabled state based on config.
    let arxiv_cfg = arxiv::get_arxiv_config(&root);
    arxiv_scheduler::on_auto_fetch_changed(arxiv_cfg.auto_fetch_enabled);

    let root_c = root.clone();
    tokio::task::spawn_blocking(move || {
        if let Err(e) = search::ensure_current(&root_c) {
            eprintln!("[search] ensure current index: {e}");
        }
    });

    Ok(config)
}

#[tauri::command]
pub async fn get_current_library(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    // Check in-memory state first (already loaded this session).
    {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        if let Some(ref p) = *guard {
            return Ok(Some(p.clone()));
        }
    }

    // Fall back to persisted store.
    let stored = load_stored_library_path(&app)
        .map(|path| security_bookmark::ensure_library_access(&app, &path));
    if let Some(ref path) = stored {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        *guard = Some(path.clone());
    }
    Ok(stored)
}

#[tauri::command]
pub async fn load_library_cache(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<PaperIndexEntry>, String> {
    let root = get_root(&state)?;
    Ok(library::load_library_cache(&root))
}

#[tauri::command]
pub async fn scan_library(expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<Vec<PaperIndexEntry>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    // Blocking IO: a 5000-paper library takes ~0.5s even on the cached path, and
    // running that inline would park one of the async runtime's workers — the same
    // pool that carries in-flight AI streaming. Hand it to the blocking pool.
    tokio::task::spawn_blocking(move || library::scan_library(&root))
        .await
        .map_err(|e| format!("scan_library task failed: {e}"))?
}

// ── Paper list ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_papers(state: State<'_, LibraryRoot>) -> Result<Vec<PaperIndexEntry>, String> {
    // list_papers re-scans so the list is always fresh.
    let root = get_root(&state)?;
    library::scan_library(&root)
}

// ── Single paper ──────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_paper_meta(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<PaperMeta, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    paper::read_meta(&root, &slug)
}

#[tauri::command]
pub async fn list_note_reference_papers(expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<Vec<crate::note_references::ReferencePaper>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || crate::note_references::list(&root)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn resolve_note_reference(paper_id: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<crate::note_references::ReferencePaper, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || crate::note_references::resolve(&root, &paper_id)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_paper_meta(
    slug: String,
    mut meta: PaperMeta,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    // `related_ids` is owned exclusively by add_related_paper/remove_related_paper.
    // Preserve whatever is on disk so a (possibly stale) metadata save can't
    // clobber links added via the related-papers popover during editing.
    if let Ok(existing) = paper::read_meta(&root, &slug) {
        meta.related_ids = existing.related_ids;
    }
    paper::write_meta(&root, &slug, &meta)?;
    refresh_search_index(&root, &slug);
    Ok(())
}

/// Remove a tag from all papers in the library (global tag deletion).
#[tauri::command]
pub async fn delete_tag(
    tag: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let dirs = paper::list_paper_dirs(&root)?;
    for (slug, _) in dirs {
        if let Ok(mut meta) = paper::read_meta(&root, &slug) {
            let before = meta.tags.len();
            meta.tags.retain(|t| t != &tag);
            if meta.tags.len() != before {
                let _ = paper::write_meta(&root, &slug, &meta);
                refresh_search_index(&root, &slug);
            }
        }
    }
    Ok(())
}

/// Create a bidirectional "related paper" link between two papers. Each paper's
/// meta.json stores the other's `id` in `related_ids`. No-op for self-links or
/// links that already exist.
#[tauri::command]
pub async fn add_related_paper(
    slug_a: String,
    slug_b: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    if slug_a == slug_b {
        return Ok(());
    }
    let root = get_root(&state)?;
    let mut meta_a = paper::read_meta(&root, &slug_a)?;
    let mut meta_b = paper::read_meta(&root, &slug_b)?;
    if meta_a.id == meta_b.id {
        return Ok(());
    }
    if !meta_a.related_ids.contains(&meta_b.id) {
        meta_a.related_ids.push(meta_b.id.clone());
        paper::write_meta(&root, &slug_a, &meta_a)?;
        refresh_search_index(&root, &slug_a);
    }
    if !meta_b.related_ids.contains(&meta_a.id) {
        meta_b.related_ids.push(meta_a.id.clone());
        paper::write_meta(&root, &slug_b, &meta_b)?;
        refresh_search_index(&root, &slug_b);
    }
    Ok(())
}

/// Remove a bidirectional related link between two papers.
#[tauri::command]
pub async fn remove_related_paper(
    slug_a: String,
    slug_b: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let mut meta_a = paper::read_meta(&root, &slug_a)?;
    let mut meta_b = paper::read_meta(&root, &slug_b)?;
    let before_a = meta_a.related_ids.len();
    meta_a.related_ids.retain(|id| id != &meta_b.id);
    if meta_a.related_ids.len() != before_a {
        paper::write_meta(&root, &slug_a, &meta_a)?;
        refresh_search_index(&root, &slug_a);
    }
    let before_b = meta_b.related_ids.len();
    meta_b.related_ids.retain(|id| id != &meta_a.id);
    if meta_b.related_ids.len() != before_b {
        paper::write_meta(&root, &slug_b, &meta_b)?;
        refresh_search_index(&root, &slug_b);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_notes(slug: String, state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    Ok(paper::read_notes(&root, &slug))
}

#[tauri::command]
pub async fn save_notes(
    slug: String,
    content: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    paper::write_notes(&root, &slug, &content)?;
    refresh_search_index(&root, &slug);
    Ok(())
}

fn note_root(state: &State<'_, LibraryRoot>, expected_root: Option<&str>) -> Result<String, String> {
    let root = get_root(state)?;
    if expected_root.is_some_and(|expected| expected != root) { return Err("Library changed".into()); }
    Ok(root)
}

#[tauri::command]
pub async fn create_library_note(collection_id: Option<String>, title: String, content: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<crate::library_notes::Snapshot, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let worker_root = root.clone();
    let note = tokio::task::spawn_blocking(move || crate::library_notes::create(&worker_root, collection_id.as_deref(), &title, &content)).await.map_err(|e| e.to_string())??;
    let index_root = root.clone(); let index_slug = note.slug.clone();
    tokio::task::spawn_blocking(move || refresh_search_index(&index_root, &index_slug));
    crate::library_notes::notify(&app, &root, &note.slug, "created");
    Ok(note)
}

#[tauri::command]
pub async fn get_library_note(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<crate::library_notes::Snapshot, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || crate::library_notes::read(&root, &slug)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_library_note(expected: crate::library_notes::Snapshot, title: String, content: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<crate::library_notes::Snapshot, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let worker_root = root.clone();
    let note = tokio::task::spawn_blocking(move || crate::library_notes::update(&worker_root, &expected, &title, &content)).await.map_err(|e| e.to_string())??;
    refresh_search_index(&root, &note.slug);
    crate::library_notes::notify(&app, &root, &note.slug, "updated");
    Ok(note)
}

#[tauri::command]
pub async fn save_library_note_metadata(slug: String, expected: PaperMeta, title: String, tags: Vec<String>, reading_status: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<PaperMeta, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let worker_root = root.clone(); let worker_slug = slug.clone();
    let meta = tokio::task::spawn_blocking(move || crate::library_notes::update_metadata(&worker_root, &worker_slug, &expected, &title, tags, &reading_status)).await.map_err(|e| e.to_string())??;
    refresh_search_index(&root, &slug);
    crate::library_notes::notify(&app, &root, &slug, "updated");
    Ok(meta)
}

#[tauri::command]
pub async fn delete_library_note(expected: crate::library_notes::Snapshot, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let worker_root = root.clone(); let slug = expected.slug.clone();
    tokio::task::spawn_blocking(move || crate::library_notes::delete(&worker_root, &expected)).await.map_err(|e| e.to_string())??;
    crate::library_notes::notify(&app, &root, &slug, "deleted");
    copilot::close_paper_ai_window(&app, &slug);
    Ok(())
}

#[tauri::command]
pub async fn list_notes(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<Vec<Note>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || paper::list_notes(&root, &slug)).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn list_deleted_notes(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<Vec<models::DeletedNote>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        paper::prune_deleted_notes(&root, &slug, chrono::Utc::now())?;
        paper::list_deleted_notes(&root, &slug)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_note(slug: String, note_id: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<Note, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        let note = paper::restore_note(&root, &slug, &note_id, None)?;
        refresh_search_index(&root, &slug);
        crate::note_trash::notify(&app, &root, &slug, &note_id, "restored");
        Ok(note)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_canvas_note_titles(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<String>, String> {
    let root = get_root(&state)?;
    let meta = paper::read_meta(&root, &slug)?;
    if meta.canvas_notes.is_empty() {
        return Ok(vec![]);
    }
    let pinned: std::collections::HashSet<&str> =
        meta.canvas_notes.iter().map(|s| s.as_str()).collect();
    let titles = paper::list_notes(&root, &slug)
        .into_iter()
        .filter(|n| pinned.contains(n.id.as_str()))
        .map(|n| n.title)
        .collect();
    Ok(titles)
}

#[tauri::command]
pub async fn get_canvas_note_titles_map(
    slugs: Vec<String>,
    state: State<'_, LibraryRoot>,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    let root = get_root(&state)?;
    let mut out = std::collections::HashMap::new();

    for slug in slugs {
        let Ok(meta) = paper::read_meta(&root, &slug) else {
            continue;
        };
        if meta.canvas_notes.is_empty() {
            continue;
        }

        let pinned: std::collections::HashSet<&str> =
            meta.canvas_notes.iter().map(|s| s.as_str()).collect();
        let titles: Vec<String> = paper::list_notes(&root, &slug)
            .into_iter()
            .filter(|n| pinned.contains(n.id.as_str()))
            .map(|n| n.title)
            .collect();

        if !titles.is_empty() {
            out.insert(slug, titles);
        }
    }

    Ok(out)
}

#[tauri::command]
pub async fn get_note(slug: String, note_id: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || paper::note_snapshot(&root, &slug, &note_id).map(|n| n.content))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn create_note(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<Note, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        let note = paper::create_note(&root, &slug)?;
        refresh_search_index(&root, &slug);
        crate::note_trash::notify(&app, &root, &slug, &note.id, "created");
        Ok(note)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_note(slug: String, note_id: String, content: String, expected_content: Option<String>, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        paper::save_note_if_current(&root, &slug, &note_id, &content, expected_content.as_deref())?;
        refresh_search_index(&root, &slug);
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

/// Store an image pasted into a note. `data` is base64 (the clipboard bytes go
/// over IPC, and base64 keeps that a compact string rather than a JSON array).
/// Returns the note-relative path to put in the markdown, e.g. `assets/x.png`.
#[tauri::command]
pub async fn save_note_asset(
    slug: String,
    ext: String,
    data: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    use base64::Engine;
    let root = note_root(&state, expected_root.as_deref())?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| format!("Invalid image data: {e}"))?;
    tokio::task::spawn_blocking(move || {
        let meta = paper::read_meta(&root, &slug)?;
        if meta.file_type.as_deref() == Some("md") { crate::library_notes::write_asset(&root, &slug, &ext, &bytes) }
        else { paper::write_note_asset(&root, &slug, &ext, &bytes) }
    }).await.map_err(|e| e.to_string())?
}

/// Read-aloud audio this paper already has for one chunk (see `speech_cache`), as a
/// data URL, or null. The read-aloud player asks before paying for a synthesis.
#[tauri::command]
pub async fn read_speech_audio(
    slug: String,
    key: String,
    state: State<'_, LibraryRoot>,
) -> Result<Option<String>, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(crate::speech_cache::read(&root, &slug, &key)?
            .map(|(bytes, mime)| crate::media::to_data_url(mime, &bytes)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Keep one synthesised read-aloud chunk in the paper's `audio/` folder, so the next
/// read of the same passage with the same voice costs nothing.
#[tauri::command]
pub async fn save_speech_audio(
    slug: String,
    key: String,
    data_url: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (mime, bytes) =
            crate::media::split_data_url(&data_url).map_err(|_| "Invalid audio data".to_string())?;
        crate::speech_cache::write(&root, &slug, &key, &mime, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read a note image back for display, as base64. The bytes are turned into a
/// blob URL in the webview — they are never written into the markdown.
#[tauri::command]
pub async fn read_note_asset(
    slug: String,
    name: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    use base64::Engine;
    let root = get_root(&state)?;
    let bytes = paper::read_note_asset(&root, &slug, &name)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub async fn rename_note(slug: String, note_id: String, title: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        paper::rename_note(&root, &slug, &note_id, &title)?;
        refresh_search_index(&root, &slug);
        crate::note_trash::notify(&app, &root, &slug, &note_id, "updated");
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_note(slug: String, note_id: String, expected_root: Option<String>, state: State<'_, LibraryRoot>, app: tauri::AppHandle) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        paper::delete_note(&root, &slug, &note_id)?;
        refresh_search_index(&root, &slug);
        crate::note_trash::notify(&app, &root, &slug, &note_id, "deleted");
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_highlights(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<Highlight>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    Ok(paper::read_highlights(&root, &slug))
}

#[tauri::command]
pub async fn save_highlights(
    slug: String,
    highlights: Vec<Highlight>,
    tombstones: Option<Vec<crate::models::HighlightTombstone>>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tokio::task::spawn_blocking(move || {
        let namespace = paper::namespace_lock(&root);
        let _guard = namespace.lock().unwrap_or_else(|e| e.into_inner());
        paper::read_meta(&root, &slug)?;
        paper::save_highlights_merged(&root, &slug, highlights, tombstones.unwrap_or_default())
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_reading_state(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Option<ReadingState>, String> {
    let root = get_root(&state)?;
    Ok(paper::read_reading_state(&root, &slug))
}

#[tauri::command]
pub async fn update_reading_state(
    slug: String,
    reading_state: ReadingState,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    paper::write_reading_state(&root, &slug, &reading_state)
}

#[tauri::command]
pub async fn get_paper_status(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<PaperStatus, String> {
    let root = get_root(&state)?;
    Ok(paper::read_status_for(&root, &slug))
}

/// Save fulltext extracted by pdfjs in the frontend (fallback when lopdf/pdftotext fail).
/// Only writes if text is non-trivially long and the paper exists.
#[tauri::command]
pub async fn save_pdfjs_fulltext(
    slug: String,
    text: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if text.trim().is_empty() {
        return Ok(());
    }
    let dir = paper::paper_dir(&root, &slug);
    if !dir.exists() {
        return Err(format!("Paper not found: {slug}"));
    }
    crate::fsutil::atomic_write_str(&dir.join("fulltext.txt"), &text)
        .map_err(|e| format!("Write fulltext: {e}"))?;
    let _ = search::index_paper(&root, &slug);
    let mut status = paper::read_status_for(&root, &slug);
    status.text_extracted = true;
    status.last_updated = chrono::Utc::now().to_rfc3339();
    paper::write_status(&root, &slug, &status)
}

#[tauri::command]
pub async fn save_fulltext(
    slug: String,
    text: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let dir = paper::paper_dir(&root, &slug);
    if !dir.exists() {
        return Err(format!("Paper not found: {slug}"));
    }

    crate::fsutil::atomic_write_str(&dir.join("fulltext.txt"), &text)
        .map_err(|e| format!("Write fulltext: {e}"))?;
    let _ = search::index_paper(&root, &slug);

    let mut status = paper::read_status_for(&root, &slug);
    status.text_extracted = !text.trim().is_empty();
    status.last_updated = chrono::Utc::now().to_rfc3339();
    paper::write_status(&root, &slug, &status)
}

// ── Sections (chapter structure) ─────────────────────────────────────────────

/// Read the stored section index for a paper (None if not yet computed).
#[tauri::command]
pub async fn get_sections(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Option<sections::PaperSections>, String> {
    let root = get_root(&state)?;
    Ok(sections::read_sections(&root, &slug))
}

/// Persist a section index computed by the frontend (embedded outline / heuristics).
#[tauri::command]
pub async fn save_sections(
    slug: String,
    data: sections::PaperSections,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let dir = paper::paper_dir(&root, &slug);
    if !dir.exists() {
        return Err(format!("Paper not found: {slug}"));
    }
    sections::write_sections(&root, &slug, &data)
}

/// LLM fallback: segment the paper into sections when structural detection failed.
/// Manually triggered from the paper context menu — never runs automatically.
#[tauri::command]
pub async fn ai_split_sections(
    slug: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<sections::PaperSections, String> {
    let root = get_root(&state)?;
    sections::ai_split_sections(&root, &slug, provider_id.as_deref(), model_id.as_deref()).await
}

/// OCR a single page image (base64-encoded JPEG).
/// Uses macOS Vision framework if available, otherwise falls back to the external `tesseract` binary.
/// Returns the recognized text, or an error string (e.g. "tesseract not installed").
#[tauri::command]
pub async fn ocr_page_base64(page_base64: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&page_base64)
        .map_err(|e| format!("base64 decode: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || crate::ocr::ocr_jpeg_bytes(&bytes))
        .await
        .map_err(|e| e.to_string())?
}

/// Translate a text snippet using the configured AI provider and translate prompt.
/// Replaces `{text}` in the prompt template with the supplied text.
#[tauri::command]
pub async fn translate_text(
    text: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    let s = settings::read_settings(&root);

    let (provider, api_key, model, _fallback) = ai_manager::resolve_provider_model_or_default(
        &root,
        s.translate_ai_provider_id.as_deref(),
        s.translate_ai_model_id.as_deref(),
    )?;

    let prompt = s.translate_ai_prompt.replace("{text}", &text);
    let messages = vec![crate::models::ChatMessage {
        role: "user".to_string(),
        content: prompt.into(),
    }];

    tauri::async_runtime::spawn(async move {
        crate::llm::chat_completion(&provider, &api_key, &model, &messages, "translate").await
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Streaming variant: emits `translate-stream-{event_id}` events with `{delta, done}`.
#[tauri::command]
pub async fn translate_text_stream(
    text: String,
    event_id: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let s = settings::read_settings(&root);

    let (provider, api_key, model, _fallback) = ai_manager::resolve_provider_model_or_default(
        &root,
        s.translate_ai_provider_id.as_deref(),
        s.translate_ai_model_id.as_deref(),
    )?;

    let prompt = s.translate_ai_prompt.replace("{text}", &text);
    let messages = vec![crate::models::ChatMessage {
        role: "user".to_string(),
        content: prompt.into(),
    }];
    let event_name = format!("translate-stream-{}", event_id);

    tauri::async_runtime::spawn(async move {
        let result = crate::llm::chat_completion_stream(
            &provider, &api_key, &model, &messages,
            &event_name, &app, false, None, "translate", None, false,
        )
        .await;
        // On success the stream helper emits its own terminal `{done:true}` event.
        // On failure it returns `Err` WITHOUT emitting anything, so the frontend —
        // which only stops "loading" when it sees `done` — would spin forever
        // (this is why a failing translate hangs while the AI tab, whose invoke
        // awaits the same call, surfaces the error). Emit a terminal event
        // carrying the error so the UI can stop and show what went wrong.
        if let Err(e) = result {
            let _ = app.emit(
                &event_name,
                serde_json::json!({ "delta": "", "done": true, "error": e }),
            );
        }
    });

    Ok(())
}

/// Generate a conversation title from the first user message and AI response.
#[tauri::command]
pub async fn generate_conversation_title(
    user_msg: String,
    ai_msg: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    let s = settings::read_settings(&root);

    let (provider, api_key, model, _fallback) = ai_manager::resolve_provider_model_or_default(
        &root,
        s.title_ai_provider_id.as_deref(),
        s.title_ai_model_id.as_deref(),
    )?;

    let prompt = s.title_ai_prompt
        .replace("{user_msg}", &user_msg)
        .replace("{ai_msg}", &ai_msg);
    let messages = vec![crate::models::ChatMessage {
        role: "user".to_string(),
        content: prompt.into(),
    }];

    let result = crate::llm::chat_completion(&provider, &api_key, &model, &messages, "title").await?;
    Ok(result.trim().to_string())
}

/// Update the user-controlled reading status: "unread" | "reading" | "read"
#[tauri::command]
pub async fn set_reading_status(
    slug: String,
    status: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let mut meta = paper::read_meta(&root, &slug)?;
    meta.reading_status = status;
    paper::write_meta(&root, &slug, &meta)?;
    refresh_search_index(&root, &slug);
    Ok(())
}

// ── PDF bytes ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn read_pdf_bytes(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<u8>, String> {
    let root = get_root(&state)?;
    let path = metadata::find_pdf_in_dir(&root, &slug);
    std::fs::read(&path).map_err(|e| format!("Cannot read PDF for {slug}: {e}"))
}

/// Rasterise one **1-based** page to a base64 PNG via the bundled PDFium engine.
/// The viewer uses this only for PDFs whose figures use fonts pdf.js can't render
/// (e.g. Type 3 fonts), where its own vector render drops the text — PDFium (the
/// same engine the AI page-view uses) renders them faithfully.
///
/// `width` / `height` are the page's on-screen box × devicePixelRatio, and the PNG
/// comes back exactly that size so the reader can show it pixel for pixel (see
/// `render::render_pdf_page_png_sized`). `dpi` is the older way to ask — any
/// whole-number DPI misses the box slightly and the page is resampled soft — and
/// is used only when no size is given.
#[tauri::command]
pub async fn render_page_png(
    slug: String,
    page: u32,
    dpi: u32,
    width: Option<u32>,
    height: Option<u32>,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    use base64::Engine as _;
    let root = get_root(&state)?;
    let pdf_path = metadata::find_pdf_in_dir(&root, &slug);
    let dpi = dpi.clamp(72, 400);
    let png = tauri::async_runtime::spawn_blocking(move || match (width, height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => {
            crate::render::render_pdf_page_png_sized(&pdf_path, page, w, h)
        }
        _ => crate::render::render_pdf_page_png(&pdf_path, page, dpi),
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(base64::engine::general_purpose::STANDARD.encode(png))
}

/// Same render as `render_page_png` at an exact pixel size, but the PNG goes back as
/// raw bytes — a binary IPC response the front end receives as an `ArrayBuffer` —
/// instead of a base64 string inside JSON, which cost a third more bytes to move
/// plus an encode here and a decode there for every page. The pixels are identical.
///
/// `width` / `height` are required and must be non-zero. A request above
/// `render::MAX_VIEW_PIXELS` comes back shrunk with its aspect ratio kept, so read
/// the PNG's own dimensions if they matter.
#[tauri::command]
pub async fn render_page_image(
    slug: String,
    page: u32,
    width: u32,
    height: u32,
    state: State<'_, LibraryRoot>,
) -> Result<tauri::ipc::Response, String> {
    if width == 0 || height == 0 {
        return Err(format!("渲染尺寸必须大于 0（收到 {width}×{height}）"));
    }
    // `find_pdf_in_dir` already maps an invalid slug to a folder that does not
    // exist; checking first just turns that into a plain error instead of a failed
    // render (and a pointless poppler attempt).
    crate::path_guard::validate_segment("paper slug", &slug)?;
    let root = get_root(&state)?;
    let pdf_path = metadata::find_pdf_in_dir(&root, &slug);
    let png = tauri::async_runtime::spawn_blocking(move || {
        crate::render::render_pdf_page_png_sized(&pdf_path, page, width, height)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(png))
}

// ── PDF import ────────────────────────────────────────────────────────────────

/// Pick one or more PDF files via the native file dialog.
/// Returns a list of absolute file paths.
#[tauri::command]
pub async fn pick_pdf_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<tauri_plugin_dialog::FilePath>>>();
    app.dialog()
        .file()
        .add_filter("PDF files", &["pdf"])
        .pick_files(move |result| {
            let _ = tx.send(result);
        });
    match rx.await.map_err(|e| e.to_string())? {
        Some(paths) => Ok(paths.iter().map(|p| p.to_string()).collect()),
        None => Ok(vec![]),
    }
}

/// Copy a PDF into the library and set up initial companion files.
/// Returns the temporary slug so the caller can immediately show the paper.
#[tauri::command]
pub async fn import_pdf(
    source_path: String,
    collection_id: Option<String>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || import_pdf_file(&root, &source_path, collection_id))
        .await.map_err(|e| e.to_string())?
}

/// Roll back only the newly reserved copy when local persistence or assignment
/// fails. A failed import must not leave an unfiled, half-written library entry.
struct PendingLocalImport {
    root: String,
    slug: String,
    reserved_dir: std::path::PathBuf,
    id: String,
    committed: bool,
}

/// Every window opens the library when it starts, so an import still copying its
/// file (no meta.json yet) must be left alone: only folders no running import
/// holds are leftovers.
fn remove_interrupted_imports(root: &str) {
    let papers_dir = std::path::Path::new(root).join("papers");
    if let Ok(entries) = std::fs::read_dir(&papers_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.starts_with("importing_")
                    && !entry.path().join("meta.json").exists()
                    && !import_in_progress(&entry.path())
                {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
        }
    }
}

/// Folder names reserved by imports still running in this process. `open_library`
/// removes `importing_*` folders without a meta.json as leftovers of an
/// interrupted import; these are not leftovers. The names carry a fresh UUID, so
/// the name alone identifies the folder, however the root path was spelled.
fn imports_in_progress() -> &'static std::sync::Mutex<std::collections::HashSet<std::ffi::OsString>> {
    static RUNNING: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<std::ffi::OsString>>> =
        std::sync::OnceLock::new();
    RUNNING.get_or_init(Default::default)
}

fn import_in_progress(dir: &std::path::Path) -> bool {
    dir.file_name().is_some_and(|name| imports_in_progress().lock().unwrap_or_else(|e| e.into_inner()).contains(name))
}

impl PendingLocalImport {
    fn new(root: &str, slug: &str, dir: &std::path::Path, id: uuid::Uuid) -> Self {
        if let Some(name) = dir.file_name() {
            imports_in_progress().lock().unwrap_or_else(|e| e.into_inner()).insert(name.to_os_string());
        }
        Self { root: root.into(), slug: slug.into(), reserved_dir: dir.into(), id: id.to_string(), committed: false }
    }
}

impl Drop for PendingLocalImport {
    fn drop(&mut self) {
        if let Some(name) = self.reserved_dir.file_name() {
            imports_in_progress().lock().unwrap_or_else(|e| e.into_inner()).remove(name);
        }
        if self.committed { return; }
        let dir = paper::find_paper_dir(&self.root, &self.slug).unwrap_or_else(|| self.reserved_dir.clone());
        // A completed metadata record must still have the identity we reserved.
        if let Ok(meta) = paper::read_meta(&self.root, &self.slug) {
            if meta.id != self.id { return; }
        } else if dir != self.reserved_dir { return; }
        let _ = search::remove_paper(&self.root, &self.slug);
        let _ = collections::purge_paper(&self.root, &self.id);
        if dir.exists() {
            if let Err(e) = std::fs::remove_dir_all(&dir) { eprintln!("[import] rollback {}: {e}", dir.display()); }
        }
    }
}

fn import_pdf_file(root: &str, source_path: &str, collection_id: Option<String>) -> Result<String, String> {
    if let Some(cid) = collection_id.as_deref().filter(|c| !c.trim().is_empty()) {
        collections::ensure_collection_can_receive_papers(root, cid)?;
    }

    let id = uuid::Uuid::new_v4();
    let temp_slug = format!("importing_{}", id.simple());

    let src = std::path::Path::new(&source_path);
    let filename = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown.pdf")
        .to_string();
    let title = src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();

    // Create paper directory
    let paper_dir = paper::reserve_paper_dir(root, &temp_slug)?;
    let temp_slug = paper_dir.file_name().unwrap().to_string_lossy().to_string();
    let mut pending = PendingLocalImport::new(root, &temp_slug, &paper_dir, id);

    // This entire function runs on the blocking pool.
    let pdf_filename = format!("{}.pdf", metadata::sanitize_filename(&title));
    let dest = paper_dir.join(&pdf_filename);
    std::fs::copy(&source_path, &dest)
        .map_err(|e| format!("Cannot copy PDF: {e}"))?;

    // Write initial meta.json
    let meta = PaperMeta {
        id: id.to_string(),
        title,
        authors: vec![],
        year: None,
        doi: None,
        arxiv_id: None,
        venue: None,
        tags: vec![],
        added_at: chrono::Utc::now().to_rfc3339(),
        original_filename: Some(filename),
        reading_status: "unread".to_string(),
        paper_abstract: None,
        bibtex: None,
        canvas_notes: vec![],
        import_source: Some("file".to_string()),
        cite_count: None,
        file_type: None,
        related_ids: Vec::new(),
        journal_rank: None,
    };
    paper::write_meta(root, &temp_slug, &meta)?;

    // Create companion files (notes.md, highlights.json, .status.json)
    paper::ensure_paper_files(root, &temp_slug);
    refresh_search_index(root, &temp_slug);

    if let Some(cid) = collection_id.filter(|c| !c.trim().is_empty()) {
        collections::move_paper_to_collection(root, &id.to_string(), &cid)?;
    }
    pending.committed = true;
    Ok(temp_slug)
}

// ── Ebook import / reading ────────────────────────────────────────────────────

/// Pick documents (PDF or ebooks) via the native file dialog.
/// `pick_pdf_files` is kept untouched for any PDF-only flows.
#[tauri::command]
pub async fn pick_import_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<tauri_plugin_dialog::FilePath>>>();
    app.dialog()
        .file()
        .add_filter(
            "PDF / Ebooks",
            &["pdf", "epub", "mobi", "azw3", "azw", "fb2", "txt", "zip"],
        )
        .pick_files(move |result| {
            let _ = tx.send(result);
        });
    match rx.await.map_err(|e| e.to_string())? {
        Some(paths) => Ok(paths.iter().map(|p| p.to_string()).collect()),
        None => Ok(vec![]),
    }
}

/// Import an ebook (EPUB / MOBI / AZW3 / FB2 / TXT) into the library.
///
/// Unlike `import_pdf` (which returns a temp slug and lets the frontend drive
/// metadata fetching / renaming / extraction), the whole ebook pipeline runs
/// here: books carry their own metadata, so there is no online lookup stage.
/// Returns the final slug.
#[tauri::command]
pub async fn import_ebook(
    source_path: String,
    collection_id: Option<String>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || import_ebook_file(&root, &source_path, collection_id))
        .await.map_err(|e| e.to_string())?
}

fn import_ebook_file(root: &str, source_path: &str, collection_id: Option<String>) -> Result<String, String> {
    if let Some(cid) = collection_id.as_deref().filter(|c| !c.trim().is_empty()) {
        collections::ensure_collection_can_receive_papers(root, cid)?;
    }

    let src = std::path::PathBuf::from(&source_path);
    let format = ebook::detect_format(&src)
        .ok_or_else(|| format!("Unsupported ebook format: {source_path}"))?;

    // Parse fully before creating anything — a broken/DRM'd book must not
    // leave a half-imported folder behind.
    let parsed = ebook::parse(&src, format)?;

    let id = uuid::Uuid::new_v4();
    let temp_slug = format!("importing_{}", id.simple());

    let filename = src
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();
    let title = if parsed.meta.title.trim().is_empty() {
        src.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string()
    } else {
        parsed.meta.title.trim().to_string()
    };

    let paper_dir = paper::reserve_paper_dir(root, &temp_slug)?;
    let temp_slug = paper_dir.file_name().unwrap().to_string_lossy().to_string();
    let mut pending = PendingLocalImport::new(root, &temp_slug, &paper_dir, id);

    // Copy the book file, named after the sanitized title with its original extension.
    let lower_name = filename.to_ascii_lowercase();
    let ext = if lower_name.ends_with(".fb2.zip") {
        "fb2.zip".to_string()
    } else {
        src.extension()
            .and_then(|e| e.to_str())
            .unwrap_or(format)
            .to_ascii_lowercase()
    };
    let mut stem: String = metadata::sanitize_filename(&title).chars().take(150).collect();
    // Never collide with companion files (fulltext.txt / notes.md) or produce
    // a hidden dotfile from an all-symbols title.
    if stem.trim().is_empty() || stem.eq_ignore_ascii_case("fulltext") || stem.eq_ignore_ascii_case("notes") {
        stem = "book".to_string();
    }
    let book_filename = format!("{stem}.{ext}");
    let dest = paper_dir.join(&book_filename);
    std::fs::copy(&source_path, &dest)
        .map_err(|e| format!("Cannot copy ebook: {e}"))?;

    // meta.json straight from the book's own metadata — no online lookup.
    let meta = PaperMeta {
        id: id.to_string(),
        title,
        authors: parsed.meta.authors.clone(),
        year: parsed.meta.year,
        doi: None,
        arxiv_id: None,
        venue: parsed.meta.publisher.clone(),
        tags: vec![],
        added_at: chrono::Utc::now().to_rfc3339(),
        original_filename: Some(filename),
        reading_status: "unread".to_string(),
        paper_abstract: parsed.meta.description.clone(),
        bibtex: None,
        canvas_notes: vec![],
        import_source: Some("file".to_string()),
        cite_count: None,
        file_type: Some(format.to_string()),
        related_ids: Vec::new(),
        journal_rank: None,
    };
    paper::write_meta(root, &temp_slug, &meta)?;
    paper::ensure_paper_files(root, &temp_slug);

    // Chapter structure from the book's own TOC.
    if let Some(secs) = ebook::sections_from(&parsed) {
        sections::write_sections(root, &temp_slug, &secs)?;
    }

    // Fulltext + status flag (search/RAG/AI all read fulltext.txt).
    let fulltext = ebook::fulltext_from(&parsed);
    if !fulltext.trim().is_empty() {
        let ft_path = paper::paper_dir(root, &temp_slug).join("fulltext.txt");
        crate::fsutil::atomic_write_str(&ft_path, &fulltext)?;
    }
    let mut status = paper::read_status_for(root, &temp_slug);
    status.metadata_fetched = true;
    status.text_extracted = !fulltext.trim().is_empty();
    status.last_updated = chrono::Utc::now().to_rfc3339();
    paper::write_status(root, &temp_slug, &status)?;

    // Canonical folder name (title-based).
    let final_slug = metadata::rename_folder(root, &temp_slug).unwrap_or_else(|_| temp_slug.clone());
    pending.slug = final_slug.clone();
    if final_slug != temp_slug {
        let _ = search::remove_paper(root, &temp_slug);
    }
    refresh_search_index(root, &final_slug);

    if let Some(cid) = collection_id.filter(|c| !c.trim().is_empty()) {
        collections::move_paper_to_collection(root, &id.to_string(), &cid)?;
    }

    pending.committed = true;
    Ok(final_slug)
}

/// Book manifest for the viewer: metadata + TOC + chapter list (no HTML yet).
#[tauri::command]
pub async fn read_ebook_manifest(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<ebook::EbookManifest, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        ebook::get_parsed(&root, &slug).map(|p| p.manifest())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One chapter's sanitize-ready HTML (1-based index).
#[tauri::command]
pub async fn read_ebook_chapter(
    slug: String,
    index: u32,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = ebook::get_parsed(&root, &slug)?;
        let i = (index as usize)
            .checked_sub(1)
            .ok_or_else(|| "Chapter index is 1-based".to_string())?;
        parsed
            .chapter_html
            .get(i)
            .cloned()
            .ok_or_else(|| format!("Chapter {index} out of range"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One chapter's normalized plain text for continuous read-aloud (1-based index).
#[tauri::command]
pub async fn read_ebook_chapter_text(
    slug: String,
    index: u32,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = ebook::get_parsed(&root, &slug)?;
        let i = (index as usize)
            .checked_sub(1)
            .ok_or_else(|| "Chapter index is 1-based".to_string())?;
        parsed
            .chapter_text
            .get(i)
            .cloned()
            .ok_or_else(|| format!("Chapter {index} out of range"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One image resource, base64-encoded. `href` is looked up in the parsed
/// book's resource map only — it never becomes a filesystem path.
#[tauri::command]
pub async fn read_ebook_resource(
    slug: String,
    href: String,
    state: State<'_, LibraryRoot>,
) -> Result<ebook::EbookResource, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = ebook::get_parsed(&root, &slug)?;
        ebook::read_resource(&parsed, &href)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Rebuild sections.json from the book's own TOC (the ebook counterpart of
/// the PDF outline/heuristic re-detect).
#[tauri::command]
pub async fn regen_ebook_sections(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<sections::PaperSections, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = ebook::get_parsed(&root, &slug)?;
        let secs = ebook::sections_from(&parsed)
            .ok_or_else(|| "No chapter structure found in this book".to_string())?;
        sections::write_sections(&root, &slug, &secs)?;
        Ok(secs)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Delete a paper by removing its entire directory from the library.
#[tauri::command]
pub async fn delete_paper(
    slug: String,
    expected_id: Option<String>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    if paper::read_meta(&root, &slug).is_ok_and(|meta| meta.file_type.as_deref() == Some("md")) {
        let worker_root = root.clone(); let worker_slug = slug.clone();
        tokio::task::spawn_blocking(move || {
            let note = crate::library_notes::read(&worker_root, &worker_slug)?;
            if expected_id.as_deref().is_some_and(|id| id != note.id) { return Err("Note identity changed".into()); }
            crate::library_notes::delete(&worker_root, &note)
        }).await.map_err(|e| e.to_string())??;
        crate::library_notes::notify(&app, &root, &slug, "deleted");
        copilot::close_paper_ai_window(&app, &slug);
        return Ok(());
    }
    let root_c = root.clone();
    let slug_c = slug.clone();
    let meta = tauri::async_runtime::spawn_blocking(move || {
        let dir = paper::paper_dir(&root_c, &slug_c);
        if !dir.exists() { return Err(format!("Paper directory not found: {slug_c}")); }
        let meta = paper::read_meta(&root_c, &slug_c).ok();
        if expected_id.as_deref().is_some_and(|id| meta.as_ref().map(|m| m.id.as_str()) != Some(id)) {
            return Err("The imported copy changed before it could be removed".into());
        }
        Ok(meta)
    }).await.map_err(|e| e.to_string())??;
    if let Some(meta) = &meta {
        let _ = rag::delete_paper_chunks(&root, &meta.id).await;
    }
    let slug_c = slug.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        if let Some(expected) = &meta {
            if paper::read_meta(&root, &slug_c).ok().map(|m| m.id) != Some(expected.id.clone()) {
                return Err("The paper changed before deletion".into());
            }
        }
        let _ = search::remove_paper(&root, &slug_c);
        if let Some(meta) = meta {
            let _ = collections::purge_paper(&root, &meta.id);
            let _ = writing::purge_paper(&root, &meta.id);
            if let Ok(changed) = paper::purge_related_links(&root, &meta.id) {
                for other_slug in changed { refresh_search_index(&root, &other_slug); }
            }
        }
        ebook::evict_from_cache(&slug_c);
        std::fs::remove_dir_all(paper::paper_dir(&root, &slug_c))
            .map_err(|e| format!("Cannot delete paper: {e}"))
    }).await.map_err(|e| e.to_string())??;
    // All deletion entry points (including batch deletion) share this command.
    // Close only this paper's AI window, and only after deletion succeeds.
    copilot::close_paper_ai_window(&app, &slug);
    Ok(())
}

/// Open the paper's actual folder in the system file manager.
#[tauri::command]
pub async fn open_paper_folder(slug: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    let dir = paper::paper_dir(&root, &slug);
    if !dir.exists() {
        return Err(format!("Paper directory not found: {}", slug));
    }
    // `dir` is derived from the library root + slug, so it's already confined.
    reveal_path_in_finder(&dir.to_string_lossy())
}

/// Copy actual PDF files in one operation, including multi-selection.
#[tauri::command]
pub async fn copy_paper_pdfs(slugs: Vec<String>, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<usize, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || crate::file_clipboard::copy_pdfs(&root, &slugs))
        .await.map_err(|e| e.to_string())?
}

/// Retain the single-file command for existing callers.
#[tauri::command]
pub async fn copy_paper_pdf(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<(), String> {
    copy_paper_pdfs(vec![slug], expected_root, state).await.map(|_| ())
}

/// Run the full metadata fetch cascade for a slug and return the updated meta.
#[tauri::command]
pub async fn fetch_metadata(
    slug: String,
    allow_title_search: Option<bool>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<PaperMeta, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let meta = if allow_title_search == Some(false) {
        metadata::fetch_and_apply_with_title_search(&root, &slug, &app, false).await?
    } else {
        metadata::fetch_and_apply(&root, &slug, &app).await?
    };
    refresh_search_index(&root, &slug);
    Ok(meta)
}

/// Fetch bibliographic metadata from Semantic Scholar and backfill any empty
/// fields on the paper — citation count, DOI, arXiv id, venue, year, authors —
/// without overwriting values the user already set.
#[tauri::command]
pub async fn fetch_citation_count(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<PaperMeta, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let update = metadata::fetch_semantic_scholar_meta(&root, &slug).await?;
    let mut meta = crate::paper::read_meta(&root, &slug)?;
    let mut changed = false;
    if let Some(u) = update {
        changed |= metadata::backfill_meta(&mut meta, &u);
    }
    changed |= crate::publication::apply_cached_review_notice(&root, &slug, &mut meta);
    if changed {
        crate::paper::write_meta(&root, &slug, &meta)?;
        refresh_search_index(&root, &slug);
    }
    Ok(meta)
}

/// Fetch (or reuse the cached) easyScholar ranking for a venue string. Ranks are
/// cached library-wide by venue, so all papers sharing a venue reuse one lookup.
/// `force` re-queries even when cached.
#[tauri::command]
pub async fn fetch_journal_rank(
    venue: String,
    force: bool,
    state: State<'_, LibraryRoot>,
) -> Result<crate::models::JournalRank, String> {
    let root = get_root(&state)?;
    let secret_key =
        ai_manager::get_api_key(&root, ai_manager::EASYSCHOLAR_KEY_ID).unwrap_or_default();
    metadata::fetch_venue_rank(&root, &venue, &secret_key, force).await
}

/// Return the whole venue→ranking cache so the UI can badge every paper (list
/// and info panel) without re-querying.
#[tauri::command]
pub async fn get_venue_ranks(
    state: State<'_, LibraryRoot>,
) -> Result<std::collections::BTreeMap<String, crate::models::JournalRank>, String> {
    let root = get_root(&state)?;
    Ok(metadata::read_venue_ranks(&root))
}

/// Return cached references for a paper (no network), with library membership
/// re-computed so newly-added papers show as linked.
#[tauri::command]
pub async fn get_cached_references(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::models::CitationRef>, String> {
    let root = get_root(&state)?;
    let mut refs = metadata::read_cached_references(&root, &slug);
    metadata::match_references_to_library(&root, &mut refs);
    Ok(refs)
}

/// Return the papers already in the library that cite this one, derived purely
/// from cached references (no network). Shaped as `CitationRef`s so the citation
/// graph can render the "cited-by" view with the same node component.
#[tauri::command]
pub async fn get_library_citers(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::models::CitationRef>, String> {
    let root = get_root(&state)?;
    Ok(metadata::library_citers(&root, &slug))
}

/// Fetch the reference list from Semantic Scholar (and cache it), then annotate
/// each reference with whether it exists in the library.
#[tauri::command]
pub async fn fetch_references(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::models::CitationRef>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let mut refs = metadata::fetch_references(&root, &slug).await?;
    metadata::match_references_to_library(&root, &mut refs);
    Ok(refs)
}

/// Store (or clear, when empty) the easyScholar secret key, encrypted at rest.
#[tauri::command]
pub async fn set_easyscholar_key(
    key: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let key = key.trim();
    if key.is_empty() {
        ai_manager::delete_api_key(&root, ai_manager::EASYSCHOLAR_KEY_ID);
        Ok(())
    } else {
        ai_manager::save_api_key(&root, ai_manager::EASYSCHOLAR_KEY_ID, key)
    }
}

/// Whether an easyScholar secret key is configured. The key itself is never
/// returned to the frontend.
#[tauri::command]
pub async fn easyscholar_key_status(state: State<'_, LibraryRoot>) -> Result<bool, String> {
    let root = get_root(&state)?;
    Ok(ai_manager::has_api_key(&root, ai_manager::EASYSCHOLAR_KEY_ID))
}

/// Store (or clear, when empty) the Semantic Scholar API key, encrypted at rest.
/// A key raises the request quota well above the anonymous shared pool, which is
/// the main cause of 429 "too many requests" failures when fetching references.
#[tauri::command]
pub async fn set_semantic_scholar_key(
    key: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let key = key.trim();
    if key.is_empty() {
        ai_manager::delete_api_key(&root, ai_manager::SEMANTIC_SCHOLAR_KEY_ID);
        Ok(())
    } else {
        ai_manager::save_api_key(&root, ai_manager::SEMANTIC_SCHOLAR_KEY_ID, key)
    }
}

/// Whether a Semantic Scholar API key is configured. The key itself is never
/// returned to the frontend.
#[tauri::command]
pub async fn semantic_scholar_key_status(state: State<'_, LibraryRoot>) -> Result<bool, String> {
    let root = get_root(&state)?;
    Ok(ai_manager::has_api_key(
        &root,
        ai_manager::SEMANTIC_SCHOLAR_KEY_ID,
    ))
}

/// Manually trigger AI-based metadata extraction for a paper (via context menu).
#[tauri::command]
pub async fn extract_metadata_ai(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<PaperMeta, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let meta = metadata::fetch_metadata_with_ai(&root, &slug, &app).await?;
    refresh_search_index(&root, &slug);
    Ok(meta)
}

#[tauri::command]
pub async fn extract_import_metadata(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<metadata::ImportMetadata, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let result = metadata::identify_document(&root, &slug, &app).await?;
    refresh_search_index(&root, &slug);
    Ok(result)
}

/// Extract first-page text from a paper's PDF (useful for manual inspection / AI calls).
#[tauri::command]
pub async fn extract_first_page_text(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    let root_c = root.clone();
    let slug_c = slug.clone();
    tauri::async_runtime::spawn_blocking(move || metadata::extract_text_sync(&root_c, &slug_c))
        .await
        .map_err(|e| e.to_string())?
}

/// Rename the paper folder to a canonical slug derived from meta.title + meta.year.
/// Returns the new slug. Never overwrites an existing folder.
#[tauri::command]
pub async fn rename_paper_folder(
    slug: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let root_c = root.clone();
    let slug_c = slug.clone();
    let new_slug =
        tauri::async_runtime::spawn_blocking(move || metadata::rename_folder(&root_c, &slug_c))
            .await
            .map_err(|e| e.to_string())??;

    if new_slug != slug {
        let _ = search::remove_paper(&root, &slug);
        // Drop the old slug's parsed-ebook cache entry: its cached `book_path`
        // now points at a folder that no longer exists.
        ebook::evict_from_cache(&slug);
    }
    refresh_search_index(&root, &new_slug);
    Ok(new_slug)
}

// ── M4: Settings ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_user_memory(
    app: tauri::AppHandle,
) -> Result<crate::user_memory::MemoryView, String> {
    tokio::task::spawn_blocking(move || crate::user_memory::get(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn configure_user_memory(
    app: tauri::AppHandle,
    enabled: bool,
    auto_learn: bool,
) -> Result<crate::user_memory::MemoryView, String> {
    tokio::task::spawn_blocking(move || crate::user_memory::configure(&app, enabled, auto_learn))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn edit_user_memory(
    app: tauri::AppHandle,
    edit: crate::user_memory::MemoryEdit,
) -> Result<crate::user_memory::MemoryView, String> {
    tokio::task::spawn_blocking(move || crate::user_memory::edit(&app, edit))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_user_memory(
    app: tauri::AppHandle,
    id: Option<String>,
) -> Result<crate::user_memory::MemoryView, String> {
    tokio::task::spawn_blocking(move || crate::user_memory::remove(&app, id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_guided_reading_settings(
    expected_root: String,
    state: State<'_, LibraryRoot>,
) -> Result<settings::GuidedReadingSettings, String> {
    let root = get_root(&state)?;
    if root != expected_root { return Err("Library changed".into()); }
    tokio::task::spawn_blocking(move || settings::read_guided_reading_settings(&root))
        .await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_guided_reading_settings(
    settings_data: settings::GuidedReadingSettings,
    expected_root: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if root != expected_root { return Err("Library changed".into()); }
    let write_root = root.clone();
    tokio::task::spawn_blocking(move || settings::write_guided_reading_settings(&write_root, &settings_data))
        .await.map_err(|e| e.to_string())??;
    let _ = app.emit("guided-reading-settings-changed", serde_json::json!({ "root": root }));
    Ok(())
}

#[tauri::command]
pub async fn get_settings(state: State<'_, LibraryRoot>) -> Result<AppSettings, String> {
    let root = get_root(&state)?;
    Ok(settings::read_settings(&root))
}

#[tauri::command]
pub async fn save_settings(
    settings_data: AppSettings,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    settings::write_settings(&root, &settings_data)
}

// ── M4: Collections ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_collections(expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<CollectionsFile, String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed".into());
    }
    tauri::async_runtime::spawn_blocking(move || collections::get_collections(&root))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_collection_pinned(
    id: String,
    pinned: bool,
    expected_root: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if expected_root != root { return Err("Library changed".into()); }
    let root_c = root.clone();
    tauri::async_runtime::spawn_blocking(move || collections::set_collection_pinned(&root_c, &id, pinned))
        .await.map_err(|e| e.to_string())??;
    let _ = app.emit("collections-changed", serde_json::json!({ "root": root }));
    Ok(())
}

#[tauri::command]
pub async fn create_collection(
    name: String,
    parent_id: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Collection, String> {
    let root = get_root(&state)?;
    collections::create_collection(&root, name, parent_id)
}

#[tauri::command]
pub async fn rename_collection(
    id: String,
    new_name: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::rename_collection(&root, &id, new_name)
}

#[tauri::command]
pub async fn move_collection(
    id: String,
    new_parent_id: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::move_collection(&root, &id, new_parent_id)
}

#[tauri::command]
pub async fn set_collection_emoji(
    id: String,
    emoji: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::set_collection_emoji(&root, &id, emoji)
}

#[tauri::command]
pub async fn delete_collection(id: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::delete_collection(&root, &id)
}

#[tauri::command]
pub async fn add_paper_to_collection(
    paper_id: String,
    collection_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::add_paper_to_collection(&root, &paper_id, &collection_id)
}

#[tauri::command]
pub async fn move_paper_to_collection(
    paper_id: String,
    collection_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::move_paper_to_collection(&root, &paper_id, &collection_id)
}

#[tauri::command]
pub async fn remove_paper_from_collection(
    paper_id: String,
    collection_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    collections::remove_paper_from_collection(&root, &paper_id, &collection_id)
}

#[tauri::command]
pub async fn list_papers_in_collection(
    collection_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<PaperIndexEntry>, String> {
    let root = get_root(&state)?;
    collections::list_papers_in_collection(&root, &collection_id)
}

#[tauri::command]
pub async fn get_papers_folder_path(state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    let path = std::path::Path::new(&root).join("papers");
    std::fs::create_dir_all(&path).map_err(|e| format!("Create papers folder: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn get_collection_folder_path(
    collection_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    let path = collections::collection_folder_path_for(&root, &collection_id)?;
    Ok(path.to_string_lossy().to_string())
}

// ── Writing reference lists ─────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_writing_lists(
    state: State<'_, LibraryRoot>,
) -> Result<writing::WritingListsFile, String> {
    let root = get_root(&state)?;
    Ok(writing::list_writing_lists(&root))
}

#[tauri::command]
pub async fn create_writing_list(
    name: String,
    state: State<'_, LibraryRoot>,
) -> Result<writing::WritingList, String> {
    let root = get_root(&state)?;
    writing::create_writing_list(&root, name)
}

#[tauri::command]
pub async fn rename_writing_list(
    id: String,
    name: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    writing::rename_writing_list(&root, &id, name)
}

#[tauri::command]
pub async fn delete_writing_list(id: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    writing::delete_writing_list(&root, &id)
}

#[tauri::command]
pub async fn add_papers_to_writing_list(
    id: String,
    paper_ids: Vec<String>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    writing::add_papers_to_writing_list(&root, &id, paper_ids)
}

#[tauri::command]
pub async fn remove_paper_from_writing_list(
    id: String,
    paper_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    writing::remove_paper_from_writing_list(&root, &id, &paper_id)
}

#[tauri::command]
pub async fn get_writing_folder_path(state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    let path = writing::writing_folder_path(&root)?;
    Ok(path.to_string_lossy().to_string())
}

// ── M4: Full-text extraction ──────────────────────────────────────────────────

#[tauri::command]
pub async fn extract_fulltext(slug: String, expected_root: Option<String>, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = note_root(&state, expected_root.as_deref())?;
    let s = settings::read_settings(&root);
    let root_c = root.clone();
    let slug_c = slug.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match extraction::extract_and_write(&root_c, &slug_c, &s) {
            extraction::ExtractionResult::Failed(e) => Err(e),
            extraction::ExtractionResult::NoText => {
                Err("No extractable text found in this PDF.".to_string())
            }
            _ => {
                let _ = search::index_paper(&root_c, &slug_c);
                Ok(())
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_fulltext(slug: String, state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    Ok(extraction::read_fulltext(&root, &slug))
}

/// Batch-extract fulltext for all papers missing it. Emits progress events.
#[tauri::command]
pub async fn batch_extract_fulltext(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;

    let slugs: Vec<String> = paper::list_paper_dirs(&root)?
        .into_iter()
        .map(|(slug, _)| slug)
        .collect();

    let total = slugs.len();

    tauri::async_runtime::spawn(async move {
        let s = settings::read_settings(&root);
        for (i, slug) in slugs.iter().enumerate() {
            let status = paper::read_status_for(&root, slug);
            if status.text_extracted {
                continue;
            }
            let r = {
                let root_c = root.clone();
                let slug_c = slug.clone();
                let sc = s.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    extraction::extract_and_write(&root_c, &slug_c, &sc)
                })
                .await
            };

            let event_payload = match r {
                Ok(extraction::ExtractionResult::Text) => {
                    // Also index in FTS.
                    let _ = search::index_paper(&root, slug);
                    serde_json::json!({
                        "slug": slug, "done": i + 1, "total": total, "ok": true
                    })
                }
                Ok(extraction::ExtractionResult::NoText) => serde_json::json!({
                    "slug": slug, "done": i + 1, "total": total, "ok": false,
                    "reason": "no_text"
                }),
                _ => serde_json::json!({
                    "slug": slug, "done": i + 1, "total": total, "ok": false,
                    "reason": "error"
                }),
            };

            let _ = app.emit("extraction_progress", event_payload);
        }
        let _ = app.emit("extraction_done", serde_json::json!({ "total": total }));
    });

    Ok(())
}

// ── M4: Full-text search ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn index_paper_search(slug: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    let root_c = root.clone();
    let slug_c = slug.clone();
    tauri::async_runtime::spawn_blocking(move || search::index_paper(&root_c, &slug_c))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rebuild_search_index(state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    let root_c = root.clone();
    tauri::async_runtime::spawn_blocking(move || search::rebuild_index(&root_c))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn search_fulltext(
    query: String,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<SearchHit>, String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed during search".to_string());
    }
    let root_c = root.clone();
    tauri::async_runtime::spawn_blocking(move || search::search_fulltext(&root_c, &query))
        .await
        .map_err(|e| e.to_string())?
}

// ── M5: AI Service Center ─────────────────────────────────────────────────────

fn emit_ai_settings_changed(app: &tauri::AppHandle, root: &str) {
    let _ = app.emit("ai-settings-changed", serde_json::json!({ "root": root }));
}

#[tauri::command]
pub async fn get_ai_settings(
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<AiSettingsInfo, String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed while loading AI settings".into());
    }
    Ok(ai_manager::to_info(
        &root,
        &ai_manager::read_ai_settings(&root),
    ))
}

#[tauri::command]
pub async fn add_ai_provider(
    provider: AiProviderInput,
    api_key: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<AiProviderInfo, String> {
    let root = get_root(&state)?;
    let p = ai_manager::add_provider(&root, provider, &api_key)?;
    emit_ai_settings_changed(&app, &root);
    Ok(AiProviderInfo {
        has_key: ai_manager::has_api_key(&root, &p.id),
        has_access_token: false,
        id: p.id,
        name: p.name,
        kind: p.kind,
        base_url: p.base_url,
        enabled: p.enabled,
        models: p.models,
        server_tools: p.server_tools,
        speech: p.speech,
    })
}

#[tauri::command]
pub async fn update_ai_provider(
    provider: AiProviderInput,
    api_key: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    ai_manager::update_provider(&root, provider, api_key.as_deref())?;
    emit_ai_settings_changed(&app, &root);
    Ok(())
}

#[tauri::command]
pub async fn delete_ai_provider(
    id: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    ai_manager::delete_provider(&root, &id)?;
    emit_ai_settings_changed(&app, &root);
    Ok(())
}

/// Store (or clear, when empty) a provider's account-level access token,
/// encrypted at rest beside its API key. MoleAPI's 系统访问令牌 is the one
/// today: it lets the balance lookup read the account balance, which an
/// uncapped API key cannot see for itself. Never returned to the frontend.
#[tauri::command]
pub async fn set_provider_access_token(
    id: String,
    token: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let token = token.trim();
    if token.is_empty() {
        ai_manager::delete_access_token(&root, &id);
        Ok(())
    } else {
        ai_manager::save_access_token(&root, &id, token)
    }
}

#[tauri::command]
pub async fn set_provider_enabled(
    id: String,
    enabled: bool,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    ai_manager::set_provider_enabled(&root, &id, enabled)?;
    emit_ai_settings_changed(&app, &root);
    Ok(())
}

#[tauri::command]
pub async fn test_ai_provider(id: String, state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);
    let provider = settings
        .providers
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("Provider not found: {id}"))?;
    // Ollama is normally keyless (local); allow an empty key for it.
    let key = ai_manager::get_api_key(&root, &id)
        .or_else(|| (provider.kind == "ollama").then(String::new))
        .ok_or("No API key configured for this provider")?;
    llm::test_connection(provider, &key).await
}

// ── M5: Model management ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn fetch_provider_models(
    id: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<AiModel>, String> {
    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);
    let provider = settings
        .providers
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("Provider not found: {id}"))?;
    // Ollama is normally keyless (local); allow an empty key for it.
    let key = ai_manager::get_api_key(&root, &id)
        .or_else(|| (provider.kind == "ollama").then(String::new))
        .ok_or("No API key configured for this provider")?;
    llm::list_models(provider, &key).await
}

#[tauri::command]
pub async fn save_provider_models(
    id: String,
    models: Vec<AiModel>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    ai_manager::save_provider_models(&root, &id, models)?;
    emit_ai_settings_changed(&app, &root);
    // Newly added models arrive without their promotion badges — those are not
    // in the list the fetch dialog reads. Fill them in shortly.
    crate::offer_sync::spawn_after_edit(&app);
    Ok(())
}

/// One model to look a promotion up for.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscountQuery {
    pub id: String,
    /// The price the catalogue quotes for this model, which selects *which*
    /// endpoint's discount applies. See `llm::fetch_openrouter_discount`.
    pub quoted_input_usd_per_million: Option<f64>,
}

/// Promotions for a batch of models, as `{ model_id: percent_off }`.
///
/// One request per model — OpenRouter publishes `pricing.discount` only under
/// `/models/{id}/endpoints`, never in the bulk list — so this fans out rather
/// than looping. Measured at roughly eight seconds for a full 414-model
/// catalogue, which is why the model-picker dialog opens first and folds these
/// in when they arrive instead of waiting.
#[tauri::command]
pub async fn fetch_openrouter_discounts(
    provider_id: String,
    models: Vec<DiscountQuery>,
    state: State<'_, LibraryRoot>,
) -> Result<std::collections::HashMap<String, u32>, String> {
    use futures::StreamExt;

    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);
    let Some(provider) = settings.providers.iter().find(|p| p.id == provider_id) else {
        return Ok(Default::default());
    };
    if !provider.base_url.to_lowercase().contains("openrouter") {
        return Ok(Default::default());
    }
    let api_key = ai_manager::get_api_key(&root, &provider_id).unwrap_or_default();

    /// Wide enough to finish a full catalogue in seconds, narrow enough not to
    /// look like an attack to the provider.
    const CONCURRENCY: usize = 8;

    let found: Vec<(String, u32)> = futures::stream::iter(models)
        .map(|q| {
            let provider = provider.clone();
            let api_key = api_key.clone();
            async move {
                crate::llm::fetch_openrouter_discount(
                    &provider,
                    &api_key,
                    &q.id,
                    q.quoted_input_usd_per_million,
                )
                .await
                // A lookup that failed is simply left out of the map. Nothing
                // here is written to disk — the map only decides which badges
                // this dialog draws — so a missing entry costs a badge until
                // the next refresh, not a saved offer.
                .ok()
                .flatten()
                .map(|percent| (q.id, percent))
            }
        })
        .buffer_unordered(CONCURRENCY)
        .filter_map(|r| async move { r })
        .collect()
        .await;

    Ok(found.into_iter().collect())
}

#[tauri::command]
pub async fn set_default_model(
    provider_id: String,
    model_id: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    ai_manager::set_default_model(&root, &provider_id, &model_id)?;
    emit_ai_settings_changed(&app, &root);
    Ok(())
}

// ── Account balances ──────────────────────────────────────────────────────────

/// One provider's balance lookup, successful or not.
///
/// A failure is reported per provider rather than failing the whole call: one
/// expired key must not blank out the balances of every other provider in the
/// picker.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BalanceResult {
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance: Option<balance::ProviderBalance>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Balances for every enabled provider that publishes one and has a key.
///
/// Fans out rather than looping: the model picker asks for all of them at once
/// when it opens, and two sequential round-trips would be visible.
#[tauri::command]
pub async fn fetch_provider_balances(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<BalanceResult>, String> {
    use futures::StreamExt;

    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);

    let targets: Vec<(models::AiProvider, String, Option<String>)> = settings
        .providers
        .iter()
        .filter(|p| p.enabled && balance::supports_balance(p))
        .filter_map(|p| {
            ai_manager::get_api_key(&root, &p.id)
                .map(|key| (p.clone(), key, ai_manager::get_access_token(&root, &p.id)))
        })
        .collect();

    let results = futures::stream::iter(targets.into_iter().map(|(provider, key, token)| async move {
        match balance::fetch(&provider, &key, token.as_deref()).await {
            Ok(b) => BalanceResult {
                provider_id: provider.id,
                balance: Some(b),
                error: None,
            },
            Err(e) => BalanceResult {
                provider_id: provider.id,
                balance: None,
                error: Some(e),
            },
        }
    }))
    .buffer_unordered(4)
    .collect::<Vec<_>>()
    .await;

    Ok(results)
}

// ── Exporting highlights and notes ────────────────────────────────────────────

/// Gather what the user wrote on a set of papers.
///
/// Also what the PDF path uses: the print-preview window renders this same
/// structure as HTML, so the three formats never drift apart in what they
/// include.
#[tauri::command(async)]
pub fn collect_annotations(
    slugs: Vec<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<annotations::ExportedPaper>, String> {
    let root = get_root(&state)?;
    Ok(annotations::collect(&root, &slugs))
}

/// Gather the selected papers, or say why there is nothing to gather.
fn papers_for_export(
    root: &str,
    slugs: &[String],
) -> Result<Vec<annotations::ExportedPaper>, String> {
    let papers = annotations::collect(root, slugs);
    if papers.is_empty() {
        return Err("没有可导出的论文。".to_string());
    }
    Ok(papers)
}

/// Everything in one file, for the user who wants exactly one file.
///
/// Returns the content rather than writing it: the save dialog belongs to the
/// frontend, and `write_bytes_to_file` already guards where bytes may land.
#[tauri::command(async)]
pub fn export_annotations(
    slugs: Vec<String>,
    format: String,
    state: State<'_, LibraryRoot>,
) -> Result<annotations::ExportFile, String> {
    let root = get_root(&state)?;
    let papers = papers_for_export(&root, &slugs)?;
    // Local time, because this lands in a document a person reads.
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
    let file_stamp = chrono::Local::now().format("%Y%m%d-%H%M").to_string();

    match format.as_str() {
        "markdown" => Ok(annotations::ExportFile {
            path: format!("批注与笔记-{file_stamp}.md"),
            content: annotations::to_markdown_combined(&papers, &stamp),
        }),
        "json" => Ok(annotations::ExportFile {
            path: format!("批注与笔记-{file_stamp}.json"),
            content: serde_json::to_string_pretty(&serde_json::json!({
                "exportedAt": stamp,
                "paperCount": papers.len(),
                "papers": papers,
            }))
            .map_err(|e| format!("序列化失败：{e}"))?,
        }),
        other => Err(format!("不支持的导出格式：{other}")),
    }
}

/// What a folder export reports back.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderExport {
    /// Absolute path of the folder that was created.
    pub dir: String,
    /// Its name on its own, for a message the user reads.
    pub name: String,
    pub file_count: usize,
    pub note_count: usize,
}

/// Write the whole export as one self-contained folder inside `parent`.
///
/// The writing happens here rather than through `write_bytes_to_file` per file
/// because this is a tree, not a file: the directories have to exist before the
/// contents, and doing that over one IPC call per file would leave a
/// half-written folder behind the moment one of them failed.
///
/// The folder is always newly created — never written into an existing one — so
/// an export cannot overwrite anything the user already had there.
#[tauri::command(async)]
pub fn export_annotations_to_folder(
    slugs: Vec<String>,
    format: String,
    parent: String,
    state: State<'_, LibraryRoot>,
) -> Result<FolderExport, String> {
    let root = get_root(&state)?;
    let papers = papers_for_export(&root, &slugs)?;
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M").to_string();
    let file_stamp = chrono::Local::now().format("%Y%m%d-%H%M").to_string();
    let files = annotations::build_tree(&papers, &format, &stamp)?;

    let parent = std::path::Path::new(&parent);
    if !parent.is_dir() {
        return Err("选择的位置不是一个文件夹。".to_string());
    }

    // Two exports in the same minute would otherwise collide; `create_dir`
    // failing on an existing name is the check, so there is no window between
    // testing and creating.
    let base = annotations::export_dir_name(&file_stamp);
    let mut dir = parent.join(&base);
    let mut n = 2;
    loop {
        match std::fs::create_dir(&dir) {
            Ok(()) => break,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if n > 50 {
                    return Err("这个文件夹里同名的导出太多了，换个位置试试。".to_string());
                }
                dir = parent.join(format!("{base}-{n}"));
                n += 1;
            }
            Err(e) => return Err(format!("创建导出文件夹失败：{e}")),
        }
    }

    let note_count = files.iter().filter(|f| f.path.starts_with("笔记/")).count();
    annotations::write_tree(&dir, &files)?;

    // Show it: an export that reports success but leaves the user hunting for
    // where it went has only half worked.
    let _ = reveal_path_in_finder(&dir.to_string_lossy());

    Ok(FolderExport {
        name: dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| base.clone()),
        dir: dir.to_string_lossy().to_string(),
        file_count: files.len(),
        note_count,
    })
}

/// Open the print-preview window for a PDF export.
///
/// PDF goes through the system print dialog rather than being written here: a
/// PDF authored in Rust would need an embedded CJK font (this app ships none,
/// and the existing jsPDF export mangles Chinese for exactly that reason), while
/// the webview already has the system's fonts and the app's own Markdown styling.
#[tauri::command]
pub async fn open_annotation_print_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    if let Some(win) = app.get_webview_window("annotation-print") {
        let _ = win.set_focus();
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(
        &app,
        "annotation-print",
        WebviewUrl::App(std::path::PathBuf::from("/")),
    )
    .title("Argus — 导出批注与笔记")
    .inner_size(860.0, 900.0)
    .min_inner_size(600.0, 420.0);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition { x: 14.0, y: 18.0 });

    builder
        .build()
        .map_err(|e| format!("Open annotation print window: {e}"))?;
    Ok(())
}

/// Hand the preview window to the OS print dialog, where "Save as PDF" lives.
///
/// `WebviewWindow::print` rather than `window.print()` from JS: WKWebView does
/// not implement the JS call, so on macOS the button would silently do nothing.
#[tauri::command]
pub fn print_annotation_window(app: tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window("annotation-print")
        .ok_or("找不到打印预览窗口。")?;
    win.print().map_err(|e| format!("打开打印对话框失败：{e}"))
}

// ── Media generation (off the chat path) ──────────────────────────────────────
//
// Text-to-image, speech, transcription, sound design, music. Provider-agnostic:
// `media::capabilities` describes what each configured provider can do and what
// knobs each task takes, and the studio renders its form from that — so adding a
// provider is an adapter, not a UI change.

/// What every configured provider can do off the chat path.
///
/// Providers with no media adapter are simply absent, which is how the studio
/// knows not to list them. A provider with no key on file is skipped too: a task
/// it could never run should not be offered.
#[tauri::command(async)]
pub fn list_media_capabilities(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<models::MediaProviderCapabilities>, String> {
    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);
    Ok(settings
        .providers
        .iter()
        .filter(|p| p.enabled && ai_manager::get_api_key(&root, &p.id).is_some())
        .filter_map(|p| {
            let capabilities = media::capabilities(p);
            if capabilities.is_empty() {
                return None;
            }
            Some(models::MediaProviderCapabilities {
                provider_id: p.id.clone(),
                provider_name: p.name.clone(),
                base_url: p.base_url.clone(),
                capabilities,
            })
        })
        .collect())
}

/// Run one media task.
///
/// Long by nature — a music job is polled for minutes — so the frontend shows a
/// spinner rather than expecting this to return quickly.
#[tauri::command]
pub async fn run_media_task(
    state: State<'_, LibraryRoot>,
    request: media::MediaRequest,
) -> Result<media::MediaResult, String> {
    let root = get_root(&state)?;
    let settings = ai_manager::read_ai_settings(&root);
    let provider = settings
        .providers
        .iter()
        .find(|p| p.id == request.provider_id)
        .cloned()
        .ok_or("找不到这个服务商，可能已经被删除了。")?;
    let key = ai_manager::get_api_key(&root, &provider.id)
        .ok_or_else(|| format!("{} 还没有配置 API Key。", provider.name))?;
    media::run(&provider, &key, &request).await
}

/// Download a media artifact the provider hosts, so it can be saved locally.
///
/// The webview cannot do this itself: a cross-origin `fetch` from
/// `tauri://localhost` to a provider CDN is blocked, and these links expire.
#[tauri::command]
pub async fn fetch_media_artifact(url: String) -> Result<Vec<u8>, String> {
    media::fetch_artifact(&url).await
}

// ── DeepSeek Files API ────────────────────────────────────────────────────────
//
// DeepSeek's vision models can read an image either inline (base64 in the
// request) or by handle, after it has been uploaded once. The handle route is
// the only one that takes an image over 32 MiB, and it lets the same figure be
// re-asked about across turns without re-sending the bytes — so the file store
// is exposed here as its own small CRUD surface, alongside the automatic
// uploads `deepseek::prepare_chat_messages` performs when a request would
// otherwise be too large to send.

/// Resolve a provider id to a DeepSeek provider plus its key.
fn deepseek_provider(root: &str, id: &str) -> Result<(models::AiProvider, String), String> {
    let settings = ai_manager::read_ai_settings(root);
    let provider = settings
        .providers
        .iter()
        .find(|p| p.id == id)
        .ok_or_else(|| format!("Provider not found: {id}"))?
        .clone();
    if !llm::is_deepseek(&provider) {
        return Err(format!(
            "「{}」不是 DeepSeek 服务商，文件接口仅 DeepSeek 提供。",
            provider.name
        ));
    }
    let key = ai_manager::get_api_key(root, id)
        .ok_or("No API key configured for this provider")?;
    Ok((provider, key))
}

/// Upload one image to DeepSeek's file store.
///
/// Takes the image as a `data:` URL — the same form the composer already
/// produces when a file is attached — so no new arbitrary-path read is added to
/// the backend. `expires_after_seconds` is optional; omitting it keeps the file
/// until it is deleted by hand.
#[tauri::command]
pub async fn deepseek_upload_file(
    provider_id: String,
    filename: String,
    data_url: String,
    expires_after_seconds: Option<u64>,
    state: State<'_, LibraryRoot>,
) -> Result<deepseek::DeepSeekFile, String> {
    use base64::Engine;
    let root = get_root(&state)?;
    let (provider, key) = deepseek_provider(&root, &provider_id)?;

    let payload = data_url
        .split_once(",")
        .map(|(_, rest)| rest)
        .unwrap_or(&data_url);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.replace(['\n', '\r'], ""))
        .map_err(|e| format!("图片解码失败：{e}"))?;

    deepseek::upload_file(&provider, &key, &filename, &bytes, expires_after_seconds).await
}

/// The documented vision limits, so the composer and the settings panel can
/// describe (and pre-check) attachments against the same numbers the request
/// path enforces. Pure data — no key or network needed.
#[tauri::command]
pub fn deepseek_vision_limits() -> deepseek::VisionLimits {
    deepseek::vision_limits()
}

/// One page of the file store, newest first by default.
#[tauri::command]
pub async fn deepseek_list_files(
    provider_id: String,
    after: Option<String>,
    limit: Option<u32>,
    order: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<deepseek::DeepSeekFileList, String> {
    let root = get_root(&state)?;
    let (provider, key) = deepseek_provider(&root, &provider_id)?;
    deepseek::list_files(&provider, &key, after.as_deref(), limit, order.as_deref()).await
}

/// Metadata for one handle — used to confirm a `file_id` is still live.
#[tauri::command]
pub async fn deepseek_retrieve_file(
    provider_id: String,
    file_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<deepseek::DeepSeekFile, String> {
    let root = get_root(&state)?;
    let (provider, key) = deepseek_provider(&root, &provider_id)?;
    deepseek::retrieve_file(&provider, &key, &file_id).await
}

/// Delete one file. Permanent on DeepSeek's side, so the caller confirms first.
#[tauri::command]
pub async fn deepseek_delete_file(
    provider_id: String,
    file_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<deepseek::DeepSeekFileDeleted, String> {
    let root = get_root(&state)?;
    let (provider, key) = deepseek_provider(&root, &provider_id)?;
    deepseek::delete_file(&provider, &key, &file_id).await
}

// ── M5: AI Summary ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn generate_summary(
    slug: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<Note, String> {
    let root = get_root(&state)?;
    ai_summary::generate_summary(
        &root,
        &slug,
        provider_id.as_deref(),
        model_id.as_deref(),
        &app,
    )
    .await
}

#[tauri::command]
pub async fn get_summary(slug: String, state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    Ok(ai_summary::read_summary(&root, &slug))
}

/// Extract the original Abstract/摘要 passage for a paper and save it to meta.json.
/// Uses the first 512 words of fulltext; falls back to the PDF front matter if no
/// fulltext is available.
#[tauri::command]
pub async fn extract_abstract_ai(
    slug: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<PaperMeta, String> {
    let root = get_root(&state)?;
    let s = settings::read_settings(&root);
    let mut meta = paper::read_meta(&root, &slug)?;

    let fulltext = extraction::read_fulltext(&root, &slug);
    let context = if fulltext.trim().is_empty() {
        let root_c = root.clone();
        let slug_c = slug.clone();
        let front_matter = tauri::async_runtime::spawn_blocking(move || {
            metadata::extract_text_sync(&root_c, &slug_c).unwrap_or_default()
        })
        .await
        .unwrap_or_default();
        metadata::leading_words(&front_matter, 512)
    } else {
        metadata::leading_words(&fulltext, 512)
    };

    if context.trim().is_empty() {
        return Err("No text could be extracted from this PDF.".to_string());
    }

    let prompt_template = s.abstract_ai_prompt.clone();
    let prompt = if prompt_template.contains("{fulltext}") {
        prompt_template.replace("{fulltext}", &context)
    } else {
        format!("{}\n\n{}", prompt_template, context)
    };

    let prov_id = provider_id
        .as_deref()
        .or(s.abstract_ai_provider_id.as_deref());
    let mdl_id = model_id.as_deref().or(s.abstract_ai_model_id.as_deref());
    let (provider, api_key, model, _fallback) =
        ai_manager::resolve_provider_model_or_default(&root, prov_id, mdl_id)?;

    let messages = vec![
        crate::models::ChatMessage {
            role: "system".to_string(),
            content: "你是一名信息抽取助手。只能从给定原文中抽取 Abstract/摘要段落，禁止生成、改写、翻译或概括。".into(),
        },
        crate::models::ChatMessage {
            role: "user".to_string(),
            content: prompt.into(),
        },
    ];

    let abstract_text = llm::chat_completion(&provider, &api_key, &model, &messages, "summary")
        .await
        .map_err(|e| format!("AI call failed: {e}"))?;

    let abstract_text = abstract_text
        .trim()
        .trim_matches('`')
        .trim()
        .trim_start_matches("Abstract")
        .trim_start_matches("ABSTRACT")
        .trim_start_matches("摘要")
        .trim_start_matches([':', '：', '.', '。', '\n', '\r', ' '])
        .trim()
        .to_string();

    if abstract_text.is_empty() || abstract_text.eq_ignore_ascii_case("not_found") {
        return Err("No abstract passage was found in the provided text.".to_string());
    }

    meta.paper_abstract = Some(abstract_text);
    paper::write_meta(&root, &slug, &meta)?;
    refresh_search_index(&root, &slug);
    Ok(meta)
}

// ── M5: Copilot ───────────────────────────────────────────────────────────────
//
// `chat_with_paper` / `chat_with_paper_event` are the pre-agent paper chat: the
// caller picked how much of the paper to inject (metadata / summary / sections /
// full text) and the backend built that context. The paper AI
// panel now runs in agent mode instead — it sends `chat_with_library` with a
// `paper_slug`, gets the paper's `get_paper` card in the system prompt, and the
// model fetches whatever else it needs. Nothing in the app calls the two
// commands below any more; they are kept for now rather than removed together
// with the UI change.

#[tauri::command]
pub async fn chat_with_paper(
    slug: String,
    messages: Vec<ChatMessage>,
    provider_id: Option<String>,
    model_id: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let root = get_root(&state)?;
    copilot::chat_with_paper(
        &root,
        &slug,
        messages,
        provider_id.as_deref(),
        model_id.as_deref(),
        &app,
    )
    .await
}

#[tauri::command]
pub async fn chat_with_paper_event(
    slug: String,
    messages: Vec<ChatMessage>,
    provider_id: Option<String>,
    model_id: Option<String>,
    event_name: String,
    use_reasoning: Option<bool>,
    reasoning_effort: Option<String>,
    context_mode: Option<String>,
    section_titles: Option<Vec<String>>,
    request_id: Option<String>,
    web_search: Option<bool>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let root = get_root(&state)?;
    // Register a cancel flag; the guard unregisters it on every exit path.
    let (_cancel_guard, cancel) = crate::cancel::CancelGuard::new(request_id);
    let section_titles = section_titles.unwrap_or_default();
    copilot::chat_with_paper_on_event(
        &root,
        &slug,
        messages,
        provider_id.as_deref(),
        model_id.as_deref(),
        &event_name,
        &app,
        use_reasoning.unwrap_or(false),
        reasoning_effort.as_deref(),
        context_mode.as_deref().unwrap_or("fulltext"),
        &section_titles,
        cancel,
        web_search.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn get_chat_history(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<Vec<ChatMessage>, String> {
    let root = get_root(&state)?;
    Ok(copilot::read_chat_history(&root, &slug))
}

#[tauri::command]
pub async fn save_chat_history(
    slug: String,
    messages: Vec<ChatMessage>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    copilot::write_chat_history(&root, &slug, &messages)
}

#[tauri::command]
pub async fn clear_chat_history(slug: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    copilot::clear_chat_history(&root, &slug)
}

#[tauri::command]
pub async fn get_paper_ai_conversations(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<serde_json::Value, String> {
    let root = get_root(&state)?;
    Ok(copilot::read_paper_ai_conversations(&root, &slug))
}

#[tauri::command]
pub async fn save_paper_ai_conversations(
    slug: String,
    conversations: serde_json::Value,
    tombstones: Option<serde_json::Value>,
    origin: Option<String>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("The active library changed before the conversation was saved.".to_string());
    }
    let tombstones = tombstones.unwrap_or_else(|| serde_json::json!([]));
    copilot::write_paper_ai_conversations(&root, &slug, &conversations, &tombstones)?;
    // Self-writes are intentionally ignored by the filesystem watcher. Tell
    // both paper AI views directly, after the merged file has been committed.
    let _ = app.emit("paper-ai-conversations-saved", serde_json::json!({
        "root": root, "slug": slug, "origin": origin,
    }));
    Ok(())
}

#[tauri::command]
pub async fn get_library_chat_history(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<ChatMessage>, String> {
    let root = get_root(&state)?;
    Ok(copilot::read_library_chat_history(&root))
}

#[tauri::command]
pub async fn save_library_chat_history(
    messages: Vec<ChatMessage>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    copilot::write_library_chat_history(&root, &messages)
}

#[tauri::command]
pub async fn clear_library_chat_history(state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    copilot::clear_library_chat_history(&root)
}

#[tauri::command]
pub async fn get_library_conversations(
    state: State<'_, LibraryRoot>,
) -> Result<serde_json::Value, String> {
    let root = get_root(&state)?;
    Ok(copilot::load_library_conversations(&root))
}

#[tauri::command]
pub async fn save_library_conversation(
    conversation: serde_json::Value,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed".into());
    }
    copilot::write_library_conversation(&root, &conversation)
}

#[tauri::command]
pub async fn delete_library_conversation(
    id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    copilot::delete_library_conversation(&root, &id)
}

/// Read a page image the agent rendered for a conversation, as a data URL, so
/// the chat can show it again after the conversation is reopened.
#[tauri::command]
pub async fn read_chat_image(
    conversation_id: String,
    file: String,
    state: State<'_, LibraryRoot>,
) -> Result<String, String> {
    let root = get_root(&state)?;
    tokio::task::spawn_blocking(move || copilot::read_conversation_image(&root, &conversation_id, &file))
        .await
        .map_err(|e| format!("Read chat image task: {e}"))?
}

/// Preview only a user-provided local document attachment; no arbitrary file paths.
#[tauri::command]
pub async fn read_office_attachment_preview(
    attachment: serde_json::Value, expected_root: String, offset: Option<usize>,
    view: Option<String>, sheet: Option<String>, start_row: Option<u32>, start_column: Option<u32>,
    state: State<'_, LibraryRoot>,
) -> Result<serde_json::Value, String> {
    let root = get_root(&state)?;
    if root != expected_root { return Err("Library changed".into()); }
    if attachment["type"] != "local_document" { return Err("Expected a local document attachment.".into()); }
    tokio::task::spawn_blocking(move || {
        let mut messages = vec![serde_json::json!({"role":"user","content":[attachment]})];
        crate::chat_attachments::stage(&root, &mut messages)?;
        let part = &messages[0]["content"][0];
        let format = crate::chat_attachments::Format::parse(part["format"].as_str().unwrap_or_default())?;
        let mut args = serde_json::json!({"attachment_id":part["id"],"offset":offset.unwrap_or(0),"max_chars":16000,"view":view.unwrap_or_else(||"text".into())});
        if matches!(format, crate::chat_attachments::Format::Xls | crate::chat_attachments::Format::Xlsx | crate::chat_attachments::Format::Csv | crate::chat_attachments::Format::Tsv) {
            if let Some(sheet) = sheet { args["sheet"] = serde_json::json!(sheet); }
            args["start_row"] = serde_json::json!(start_row.unwrap_or(1));
            args["start_column"] = serde_json::json!(start_column.unwrap_or(1));
        }
        crate::chat_attachments::Attachments::from_messages(&messages).call_tool(&root, format.read_tool(), &args, false)
    }).await.map_err(|e| format!("Read Office attachment preview: {e}"))?
}

/// Give a branch independent copies of the immutable images in its context.
#[tauri::command]
pub async fn copy_chat_branch_images(
    source_id: String,
    target_id: String,
    files: Vec<String>,
    expected_root: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if root != expected_root { return Err("Library changed".into()); }
    tokio::task::spawn_blocking(move || copilot::copy_chat_branch_images(&root, &source_id, &target_id, &files))
        .await.map_err(|e| format!("Copy branch images task: {e}"))?
}

// ── M7: RAG Settings ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_rag_settings(state: State<'_, LibraryRoot>) -> Result<RagSettings, String> {
    let root = get_root(&state)?;
    Ok(rag::get_rag_settings(&root))
}

/// Every window holds its own copy of the RAG store, and the settings modal can
/// be opened from more than one of them (the embedding map has its own), so a
/// save is broadcast as `rag-settings-changed` (payload `{}`). Two listeners
/// reload on it: the main window's RAG store, which gates the vectorize menus
/// in the paper list and the collection menu, and any mounted RAG settings
/// panel (`RagSettings.vue`), in whatever window it is open. Emitted only after
/// the write succeeded.
#[tauri::command]
pub async fn save_rag_settings(
    settings: RagSettings,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    rag::save_rag_settings(&root, &settings)?;
    let _ = app.emit("rag-settings-changed", serde_json::json!({}));
    Ok(())
}

#[tauri::command]
pub async fn get_vector_store_info(
    state: State<'_, LibraryRoot>,
) -> Result<VectorStoreInfo, String> {
    let root = get_root(&state)?;
    rag::get_vector_store_info(&root).await
}

#[tauri::command]
pub async fn sync_vectorized_flags(
    state: State<'_, LibraryRoot>,
) -> Result<(usize, usize), String> {
    let root = get_root(&state)?;
    rag::sync_vectorized_flags(&root).await
}

/// Delete every vector stored under one embedding model. Returns rows removed.
#[tauri::command]
pub async fn delete_model_embeddings(
    model: String,
    state: State<'_, LibraryRoot>,
) -> Result<usize, String> {
    let root = get_root(&state)?;
    rag::delete_model_embeddings(&root, &model).await
}

// ── M7: Vectorization ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn vectorize_paper(
    slug: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    rag::vectorize_paper(&root, &slug, &app).await
}

#[tauri::command]
pub async fn rebuild_vector_store(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    let root = get_root(&state)?;
    rag::rebuild_vector_store(&root, &app).await
}

#[tauri::command]
pub async fn start_batch_vectorize(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    rag::rebuild_vector_store(&root, &app).await.map(|_| ())
}

#[tauri::command]
pub async fn cancel_batch_vectorize() -> Result<(), String> {
    rag::cancel_batch_vectorize();
    Ok(())
}

#[tauri::command]
pub async fn get_paper_vectorize_input(
    slug: String,
    state: State<'_, LibraryRoot>,
) -> Result<crate::models::PaperVectorizeInput, String> {
    let root = get_root(&state)?;
    rag::get_paper_vectorize_input(&root, &slug)
}

#[tauri::command]
pub async fn embed_and_store_chunks(
    slug: String,
    paper_id: String,
    paper_title: String,
    chunks: Vec<crate::models::ChunkInput>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    let root = get_root(&state)?;
    rag::embed_and_store_chunks(&root, &slug, &paper_id, &paper_title, chunks, &app).await
}

// ── M7: Library chat ─────────────────────────────────────────────────────────
//
// Every chat surface in the app sends `knowledge_source: "agent"` now. The
// library chat also sends `plain_fallback`, which lets a question the agent
// cannot take (no tool calling, DeepSeek web search, a spoken reply) be
// answered without tools instead of failing. The non-agent branch at the bottom
// is what those fallback turns run on; no window reaches it directly any more.
// It knows only "papers" (pinned papers' full text) and "none" (a plain
// answer); an older caller still naming a retrieval source ("paper-rag",
// "snippets", …) gets a plain answer rather than an error. Chat does not use
// the vector store at all — that serves the embedding map.

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn prepare_library_chat_context(
    messages: Vec<AgentMessage>, provider_id: Option<String>, model_id: Option<String>,
    selected_paper_slugs: Option<Vec<String>>, web_search: Option<bool>,
    mode: String, previous_usage: Option<crate::chat_context::ContextUsage>, event_name: String, request_id: Option<String>,
    paper_slug: Option<String>, current_page: Option<u32>, canvas_id: Option<String>,
    plain_fallback: Option<bool>, expected_root: Option<String>,
    state: State<'_, LibraryRoot>, app: tauri::AppHandle,
) -> Result<crate::chat_context::PreparedContext, String> {
    if !matches!(mode.as_str(), "inspect" | "auto" | "manual") { return Err("Unknown context operation.".into()); }
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed during context preparation".into());
    }
    let (_guard, cancel) = crate::cancel::CancelGuard::new(request_id);
    copilot::prepare_library_context(&root, messages, provider_id.as_deref(), model_id.as_deref(),
        &selected_paper_slugs.unwrap_or_default(), web_search.unwrap_or(false), &mode, previous_usage.as_ref(),
        &event_name, &app, cancel, paper_slug.as_deref(), current_page, canvas_id.as_deref(), plain_fallback.unwrap_or(true)).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn chat_with_library(
    // Agent-capable: an assistant turn may carry `tool_calls` and a `tool`
    // message its `tool_call_id`, so a follow-up turn can replay what earlier
    // turns already looked up. The tool-free path converts these down to plain
    // role/content messages, which is all it uses.
    messages: Vec<AgentMessage>,
    provider_id: Option<String>,
    model_id: Option<String>,
    event_name: Option<String>,
    sources_event_name: Option<String>,
    knowledge_source: Option<String>,
    selected_paper_slugs: Option<Vec<String>>,
    attachments: Option<Vec<crate::models::ChatContentPart>>,
    use_reasoning: Option<bool>,
    reasoning_effort: Option<String>,
    request_id: Option<String>,
    web_search: Option<bool>,
    // Agent mode only: how many tool rounds the model may take.
    agent_max_rounds: Option<usize>,
    // Opaque to the backend; echoed back in the cache-keepalive status so the
    // chat window knows which conversation is being kept warm.
    conversation_id: Option<String>,
    // Agent mode only: the paper this conversation is about, if it is anchored
    // to one. The paper AI panel sends it so the model starts with that paper's
    // card already in front of it.
    paper_slug: Option<String>,
    // Agent mode only: the 1-based PDF page the reader is currently viewing, so
    // the model can resolve "this page" to a real page. Volatile — appended to
    // the live turn, never the cached paper card.
    current_page: Option<u32>,
    // Agent mode only: the canvas this conversation is about (the "问画布" chat).
    // Its presence is what lets the model reach the `edit_canvas` tool, and it is
    // the only canvas any edit can touch — the model never names one itself.
    canvas_id: Option<String>,
    // Agent mode only: answer without tools, with a notice, when the agent
    // cannot take this question. Only the library chat opts in — the paper AI
    // panel and the canvas chat keep failing loudly, since the canvas chat's
    // whole point is a tool.
    plain_fallback: Option<bool>,
    manage_context: Option<bool>,
    // The usage `prepare_library_chat_context` just returned for these
    // messages, calibrated by the last live request; the agent's first round
    // measures against it instead of raw estimates.
    previous_usage: Option<crate::chat_context::ContextUsage>,
    // Synthetic guided-reading presets and metadata tasks are not user evidence.
    learn_user_profile: Option<bool>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    // Which window asked. The cache keepalive runs until this window closes,
    // and agent mode is reachable from the main window (paper AI panel, canvas
    // chat), the popped-out paper AI window, and the chat window.
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let root = get_root(&state)?;
    if expected_root
        .as_deref()
        .is_some_and(|expected| expected != root)
    {
        return Err("Library changed during chat".into());
    }
    let event_name = event_name.unwrap_or_else(|| "library-chat".to_string());
    // Where the tool-free path (a fallback turn, or an old non-agent caller)
    // sends the papers it answered from. The agent loop itself emits no sources.
    let sources_event_name =
        sources_event_name.unwrap_or_else(|| "library-chat-sources".to_string());
    // Register a cancel flag; the guard unregisters it on every exit path.
    let (_cancel_guard, cancel) = crate::cancel::CancelGuard::new(request_id);
    let observation = if learn_user_profile.unwrap_or(true) {
        crate::user_memory::observe(
            &app,
            &messages,
            &root,
            conversation_id.as_deref(),
            if canvas_id.is_some() {
                "canvas"
            } else if paper_slug.is_some() {
                "paper"
            } else {
                "library"
            },
        )
    } else {
        None
    };
    // Pin the answer's provider/model now. Later changes to the default must
    // not redirect a queued memory job to a different (possibly costly) model.
    let memory_model = observation.as_ref().and_then(|_| {
        crate::ai_manager::resolve_provider_model_or_default(&root, provider_id.as_deref(), model_id.as_deref())
            .ok().map(|(provider, _, model, _)| (provider.id, model))
    });
    let completion_cancel = cancel.clone();
    let outcome = async {
        // Agent mode drives its own retrieval through the MCP tools instead of
        // taking a pre-built context, so it takes a different path entirely.
        if knowledge_source.as_deref() == Some("agent") {
            let pins = selected_paper_slugs.unwrap_or_default();
            let web_search = web_search.unwrap_or(false);
            let fallback_allowed = plain_fallback == Some(true);

            // Decided before any MCP server is started: a question that is going
            // to be answered without tools should not pay for connecting them.
            if fallback_allowed {
                let reason = crate::ai_manager::resolve_provider_model_or_default(
                    &root,
                    provider_id.as_deref(),
                    model_id.as_deref(),
                )
                .ok()
                .and_then(|(provider, _, model, _)| {
                    copilot::plain_fallback_reason(&provider, &model, web_search)
                });
                if let Some(reason) = reason {
                    return copilot::chat_with_library_fallback(
                        &root,
                        &messages,
                        provider_id.as_deref(),
                        model_id.as_deref(),
                        &event_name,
                        &sources_event_name,
                        &pins,
                        reason,
                        None,
                        use_reasoning.unwrap_or(false),
                        reasoning_effort.as_deref(),
                        &app,
                        cancel,
                        web_search,
                    )
                    .await;
                }
            }

            // Kept only when a refusal could still be answered another way; the
            // agent consumes its own copy.
            let retry_with = fallback_allowed.then(|| messages.clone());
            let outcome = copilot::chat_with_library_agent(
                &root,
                messages,
                provider_id.as_deref(),
                model_id.as_deref(),
                &event_name,
                use_reasoning.unwrap_or(false),
                reasoning_effort.as_deref(),
                agent_max_rounds,
                conversation_id.as_deref(),
                paper_slug.as_deref(),
                current_page,
                canvas_id.as_deref(),
                &pins,
                window.label(),
                &app,
                cancel.clone(),
                web_search,
                manage_context.unwrap_or(false),
                previous_usage.as_ref(),
                observation.as_ref(),
            )
            .await;

            return match outcome {
                // The provider refused the `tools` field on the very first call, so
                // nothing has been streamed or run yet. Nothing is remembered: the
                // next question tries the agent again, which costs one refused
                // request but can never leave a working model stuck without tools
                // because of one misread error.
                Err(e) if e.starts_with(crate::llm::TOOLS_REJECTED_PREFIX) => {
                    let detail = crate::llm::strip_tools_rejected(&e).to_string();
                    match retry_with {
                        Some(msgs) => {
                            copilot::chat_with_library_fallback(
                                &root,
                                &msgs,
                                provider_id.as_deref(),
                                model_id.as_deref(),
                                &event_name,
                                &sources_event_name,
                                &pins,
                                "rejected",
                                Some(&detail),
                                use_reasoning.unwrap_or(false),
                                reasoning_effort.as_deref(),
                                &app,
                                cancel,
                                web_search,
                            )
                            .await
                        }
                        None => Err(detail),
                    }
                }
                other => other,
            };
        }

        copilot::chat_with_library(
            &root,
            // No tool loop here: drop any replayed tool exchange (the `tool`
            // results and the empty assistant turn that carried the `tool_calls`),
            // leaving the plain user/assistant/system messages it expects.
            messages
                .iter()
                .filter(|m| m.role != "tool" && m.tool_calls.is_none())
                .map(AgentMessage::to_chat_message)
                .collect(),
            provider_id.as_deref(),
            model_id.as_deref(),
            &event_name,
            &sources_event_name,
            knowledge_source.as_deref(),
            selected_paper_slugs.as_deref(),
            attachments.as_deref(),
            use_reasoning.unwrap_or(false),
            reasoning_effort.as_deref(),
            &app,
            cancel,
            web_search.unwrap_or(false),
        )
        .await
    }
    .await;
    if outcome
        .as_ref()
        .is_ok_and(|answer| !answer.trim().is_empty())
        && !completion_cancel
            .as_ref()
            .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::SeqCst))
    {
        if let (Some(observation), Some((provider, model))) = (observation, memory_model) {
            crate::user_memory::schedule(&app, &root, Some(&provider), Some(&model), observation);
        }
    }
    outcome
}

#[tauri::command]
pub async fn open_note_window(
    app: tauri::AppHandle,
    state: State<'_, LibraryRoot>,
    slug: String,
    note_id: String,
    title: String,
    window_label: Option<String>,
    expected_root: Option<String>,
) -> Result<(), String> {
    use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder, WindowEvent};
    let root = note_root(&state, expected_root.as_deref())?;

    let (width, height) =
        load_note_window_size(&app).unwrap_or((NOTE_DEFAULT_WINDOW_W, NOTE_DEFAULT_WINDOW_H));
    let window_label = window_label
        .filter(|label| is_valid_note_window_label(label))
        .unwrap_or_else(unique_note_window_label);

    let builder = WebviewWindowBuilder::new(
        &app,
        &window_label,
        WebviewUrl::App(std::path::PathBuf::from("/")),
    )
    .title(&format!("{} — Argus 笔记", title))
    .inner_size(width, height)
    .min_inner_size(NOTE_MIN_WINDOW_W, NOTE_MIN_WINDOW_H);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    let win = builder
        .build()
        .map_err(|e| format!("Open note window: {e}"))?;

    let win_ref = win.clone();
    let app_handle = app.clone();
    win.on_window_event(move |event| {
        let save = |w: &tauri::WebviewWindow| {
            if let (Ok(phys), Ok(sf)) = (w.inner_size(), w.scale_factor()) {
                if phys.width > 0 && phys.height > 0 {
                    save_note_window_size(
                        &app_handle,
                        phys.width as f64 / sf,
                        phys.height as f64 / sf,
                    );
                }
            }
        };
        match event {
            WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. } => save(&win_ref),
            _ => {}
        }
    });

    let win_c = win.clone();
    let app_c = app.clone();
    let window_label_c = window_label.clone();
    let data_event = note_window_data_event(&window_label_c);
    let data = serde_json::json!({ "root": root, "slug": slug, "noteId": note_id, "title": title });
    tauri::async_runtime::spawn(async move {
        // Wait for macOS frame restoration to settle, then re-apply the saved size.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let _ = win_c.unmaximize();
        let _ = win_c.set_size(tauri::LogicalSize::new(width, height));
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let _ = app_c.emit_to(
            tauri::EventTarget::webview_window(window_label_c),
            &data_event,
            data,
        );
    });

    Ok(())
}

fn unique_note_window_label() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    format!("note-window-{nanos}")
}

fn is_valid_note_window_label(label: &str) -> bool {
    label.starts_with("note-window-")
        && label.len() <= 128
        && label
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

fn note_window_data_event(window_label: &str) -> String {
    format!("note-window-data-{window_label}")
}

const NOTE_WINDOW_SIZE_STORE_KEY: &str = "note_window_size_v1";
const NOTE_DEFAULT_WINDOW_W: f64 = 680.0;
const NOTE_DEFAULT_WINDOW_H: f64 = 760.0;
const NOTE_MIN_WINDOW_W: f64 = 400.0;
const NOTE_MIN_WINDOW_H: f64 = 400.0;

fn load_note_window_size(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    use tauri_plugin_store::StoreExt;
    let store = app.store("settings.json").ok()?;
    let value = store.get(NOTE_WINDOW_SIZE_STORE_KEY)?;
    let width = value.get("w")?.as_f64()?;
    let height = value.get("h")?.as_f64()?;
    if width >= NOTE_MIN_WINDOW_W
        && height >= NOTE_MIN_WINDOW_H
        && width <= 4000.0
        && height <= 3000.0
    {
        Some((width, height))
    } else {
        None
    }
}

fn save_note_window_size(app: &tauri::AppHandle, width: f64, height: f64) {
    use tauri_plugin_store::StoreExt;
    if width < NOTE_MIN_WINDOW_W || height < NOTE_MIN_WINDOW_H {
        return;
    }
    if let Ok(store) = app.store("settings.json") {
        store.set(
            NOTE_WINDOW_SIZE_STORE_KEY,
            serde_json::json!({ "w": width, "h": height }),
        );
        let _ = store.save();
    }
}

#[tauri::command]
pub async fn open_paper_ai_window(
    slug: String,
    app: tauri::AppHandle,
) -> Result<(), String> {
    copilot::open_paper_ai_window(&app, &slug)
}

#[tauri::command]
pub async fn open_library_chat_window(app: tauri::AppHandle) -> Result<(), String> {
    copilot::open_library_chat_window(&app)
}

// ── Embedding map window ──────────────────────────────────────────────────────

const EMBED_MAP_WINDOW_SIZE_KEY: &str = "embedding_map_window_size";
const EMBED_MAP_DEFAULT_W: f64 = 1080.0;
const EMBED_MAP_DEFAULT_H: f64 = 720.0;
const EMBED_MAP_MIN_W: f64 = 680.0;
const EMBED_MAP_MIN_H: f64 = 480.0;

fn load_embedding_map_window_size(app: &tauri::AppHandle) -> Option<(f64, f64)> {
    use tauri_plugin_store::StoreExt;
    let store = app.store("settings.json").ok()?;
    let v = store.get(EMBED_MAP_WINDOW_SIZE_KEY)?;
    let w = v.get("w")?.as_f64()?;
    let h = v.get("h")?.as_f64()?;
    if w >= EMBED_MAP_MIN_W && h >= EMBED_MAP_MIN_H && w <= 4000.0 && h <= 3000.0 {
        Some((w, h))
    } else {
        None
    }
}

fn save_embedding_map_window_size(app: &tauri::AppHandle, width: f64, height: f64) {
    use tauri_plugin_store::StoreExt;
    if width < EMBED_MAP_MIN_W || height < EMBED_MAP_MIN_H {
        return;
    }
    if let Ok(store) = app.store("settings.json") {
        store.set(
            EMBED_MAP_WINDOW_SIZE_KEY,
            serde_json::json!({ "w": width, "h": height }),
        );
        let _ = store.save();
    }
}

#[tauri::command]
pub async fn open_embedding_map_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};

    if let Some(win) = app.get_webview_window("embedding-map") {
        let _ = win.set_focus();
        return Ok(());
    }

    let (width, height) = load_embedding_map_window_size(&app)
        .unwrap_or((EMBED_MAP_DEFAULT_W, EMBED_MAP_DEFAULT_H));

    let builder = WebviewWindowBuilder::new(
        &app,
        "embedding-map",
        WebviewUrl::App(std::path::PathBuf::from("/")),
    )
    .title("Argus — 向量图谱")
    .inner_size(width, height)
    .min_inner_size(EMBED_MAP_MIN_W, EMBED_MAP_MIN_H);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition { x: 14.0, y: 22.0 });

    let win = builder
        .build()
        .map_err(|e| format!("Open embedding map window: {e}"))?;

    let win_ref = win.clone();
    let app_handle = app.clone();
    win.on_window_event(move |event| {
        let save = |w: &tauri::WebviewWindow| {
            if let (Ok(phys), Ok(sf)) = (w.inner_size(), w.scale_factor()) {
                if phys.width > 0 && phys.height > 0 {
                    save_embedding_map_window_size(
                        &app_handle,
                        phys.width as f64 / sf,
                        phys.height as f64 / sf,
                    );
                }
            }
        };
        match event {
            WindowEvent::Resized(_) | WindowEvent::CloseRequested { .. } => save(&win_ref),
            _ => {}
        }
    });

    let win_c = win.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let _ = win_c.unmaximize();
        let _ = win_c.set_size(tauri::LogicalSize::new(width, height));
    });

    Ok(())
}

/// Open the media studio — text-to-image, speech, transcription, music.
///
/// Its own window rather than a tab: a generation run takes seconds to minutes
/// and produces artifacts worth keeping on screen while reading a paper next to
/// them. Deliberately simpler than `open_embedding_map_window`: there is nothing
/// here whose size is worth persisting.
#[tauri::command]
pub async fn open_media_studio_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    if let Some(win) = app.get_webview_window("media-studio") {
        let _ = win.set_focus();
        return Ok(());
    }

    let builder = WebviewWindowBuilder::new(
        &app,
        "media-studio",
        WebviewUrl::App(std::path::PathBuf::from("/")),
    )
    .title("Argus — 媒体工坊")
    .inner_size(1080.0, 760.0)
    .min_inner_size(720.0, 520.0);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition { x: 14.0, y: 18.0 });

    builder
        .build()
        .map_err(|e| format!("Open media studio window: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn get_embedding_map(
    model: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<crate::models::EmbeddingMapData, String> {
    let root = get_root(&state)?;
    rag::get_embedding_map(&root, model).await
}

#[tauri::command]
pub async fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    let main = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window not found".to_string())?;

    if let Some(chat) = app.get_webview_window("library-chat") {
        let _ = chat.set_always_on_top(false);
        let _ = chat.set_focusable(false);
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app.show();
    }

    let _ = main.show();
    let _ = main.unminimize();
    let _ = main.set_always_on_top(true);
    let _ = main.set_focus();

    let app_for_retry = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(140)).await;
        if let Some(main) = app_for_retry.get_webview_window("main") {
            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
    });

    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.set_focus();
            let _ = main.set_always_on_top(false);
            let _ = main.set_focus();
        }
        if let Some(chat) = app.get_webview_window("library-chat") {
            let _ = chat.set_focusable(true);
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn save_chat_window_size(
    width: f64,
    height: f64,
    app: tauri::AppHandle,
) -> Result<(), String> {
    copilot::save_library_chat_window_size(&app, width, height);
    Ok(())
}

#[tauri::command]
pub async fn save_paper_ai_window_size(
    width: f64,
    height: f64,
    app: tauri::AppHandle,
) -> Result<(), String> {
    copilot::save_paper_ai_window_size(&app, width, height);
    Ok(())
}

// ── M8: arXiv window ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn open_arxiv_window(app: tauri::AppHandle) -> Result<(), String> {
    arxiv::open_arxiv_window(&app)
}

#[tauri::command]
pub async fn save_arxiv_window_size(
    width: f64,
    height: f64,
    app: tauri::AppHandle,
) -> Result<(), String> {
    arxiv::save_arxiv_window_size(&app, width, height);
    Ok(())
}

// ── M8: arXiv config ─────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_arxiv_config(state: State<'_, LibraryRoot>) -> Result<ArxivConfig, String> {
    let root = get_root(&state)?;
    Ok(arxiv::get_arxiv_config(&root))
}

#[tauri::command]
pub async fn save_arxiv_config(
    config: ArxivConfig,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    arxiv::save_arxiv_config(&root, &config)
}

#[tauri::command]
pub async fn set_arxiv_auto_fetch(
    enabled: bool,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let mut config = arxiv::get_arxiv_config(&root);
    config.auto_fetch_enabled = enabled;
    arxiv::save_arxiv_config(&root, &config)?;
    arxiv_scheduler::set_enabled(enabled);
    Ok(())
}

#[tauri::command]
pub async fn get_arxiv_schedule_status(
    state: State<'_, LibraryRoot>,
) -> Result<ArxivScheduleStatus, String> {
    let root = get_root(&state)?;
    // Polled every few seconds; it reads the whole inbox when no run is active.
    tokio::task::spawn_blocking(move || arxiv::get_schedule_status(&root))
        .await
        .map_err(|e| e.to_string())
}

// ── M8: arXiv fetch (HTTP in TypeScript via plugin-http, Rust only stores) ───

#[tauri::command]
pub async fn store_arxiv_papers(
    papers: Vec<ArxivPaper>,
    update_last_fetch: bool,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<Vec<ArxivPaper>, String> {
    let root = get_root(&state)?;
    let inbox = arxiv::merge_into_inbox(&root, papers)?;
    if update_last_fetch {
        let mut config = arxiv::get_arxiv_config(&root);
        config.last_fetch_date = Some(chrono::Local::now().format("%Y-%m-%d").to_string());
        let _ = arxiv::save_arxiv_config(&root, &config);
    }
    let _ = app.emit(
        "arxiv-new-recommendations",
        serde_json::json!({ "count": inbox.papers.iter().filter(|p| !p.in_library).count() }),
    );
    Ok(inbox.papers)
}

#[tauri::command]
pub async fn get_arxiv_inbox(state: State<'_, LibraryRoot>) -> Result<ArxivInbox, String> {
    let root = get_root(&state)?;

    let mut inbox = arxiv::get_inbox(&root);
    arxiv::mark_in_library_statuses(&root, &mut inbox.papers);
    Ok(inbox)
}

#[tauri::command]
pub async fn refresh_arxiv_inbox(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ArxivInbox, String> {
    let root = get_root(&state)?;
    let inbox = arxiv::prune_low_relevance(&root)?;
    let _ = app.emit(
        "arxiv-new-recommendations",
        serde_json::json!({ "count": inbox.papers.iter().filter(|p| !p.in_library).count() }),
    );
    Ok(inbox)
}

// ── M8: arXiv batch delete ────────────────────────────────────────────────────

#[tauri::command]
pub async fn delete_arxiv_inbox_by_date(
    date: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ArxivInbox, String> {
    let root = get_root(&state)?;
    let inbox = arxiv::delete_inbox_by_date(&root, &date)?;
    let _ = app.emit(
        "arxiv-new-recommendations",
        serde_json::json!({ "count": inbox.papers.iter().filter(|p| !p.in_library).count() }),
    );
    Ok(inbox)
}

#[tauri::command]
pub async fn delete_arxiv_papers(
    arxiv_ids: Vec<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ArxivInbox, String> {
    let root = get_root(&state)?;
    let inbox = arxiv::delete_inbox_papers(&root, &arxiv_ids)?;
    let _ = app.emit(
        "arxiv-new-recommendations",
        serde_json::json!({ "count": inbox.papers.iter().filter(|p| !p.in_library).count() }),
    );
    Ok(inbox)
}

// ── M8: arXiv recently filtered ──────────────────────────────────────────────

/// Papers the analysis took out of the inbox for scoring below the threshold,
/// newest first.
#[tauri::command]
pub async fn get_arxiv_filtered(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::models::ArxivFilteredPaper>, String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || arxiv::get_filtered(&root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn restore_arxiv_filtered(
    arxiv_ids: Vec<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ArxivInbox, String> {
    let root = get_root(&state)?;
    let inbox = tauri::async_runtime::spawn_blocking(move || -> Result<ArxivInbox, String> {
        let mut inbox = arxiv::restore_filtered(&root, &arxiv_ids)?;
        arxiv::mark_in_library_statuses(&root, &mut inbox.papers);
        Ok(inbox)
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = app.emit(
        "arxiv-new-recommendations",
        serde_json::json!({ "count": inbox.papers.iter().filter(|p| !p.in_library).count() }),
    );
    Ok(inbox)
}

#[tauri::command]
pub async fn clear_arxiv_filtered(state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || arxiv::clear_filtered(&root))
        .await
        .map_err(|e| e.to_string())?
}

// ── M8: arXiv read status & rating ───────────────────────────────────────────

#[tauri::command]
pub async fn mark_arxiv_paper_read(
    arxiv_id: String,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    arxiv::mark_paper_read(&root, &arxiv_id)
}

#[tauri::command]
pub async fn rate_arxiv_paper(
    arxiv_id: String,
    rating: u8,
    state: State<'_, LibraryRoot>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    arxiv::rate_paper(&root, &arxiv_id, rating)
}

// ── M8: arXiv AI analysis ────────────────────────────────────────────────────

#[tauri::command]
pub async fn analyze_arxiv_paper(
    arxiv_id: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let root_c = root.clone();
    let app_c = app.clone();
    tokio::spawn(async move {
        if let Err(e) = arxiv::analyze_single(&root_c, &arxiv_id, &app_c).await {
            eprintln!("Single analysis error: {}", e);
            let _ = app_c.emit(
                "arxiv-analysis",
                serde_json::json!({
                    "done": 0, "total": 0, "arxiv_id": arxiv_id,
                    "status": "error", "message": e
                }),
            );
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn start_arxiv_analysis(
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let root_c = root.clone();
    let app_c = app.clone();
    tokio::spawn(async move {
        if let Err(e) = arxiv::start_analysis(&root_c, &app_c).await {
            eprintln!("Analysis error: {}", e);
            let _ = app_c.emit(
                "arxiv-analysis",
                serde_json::json!({
                    "done": 0, "total": 0, "arxiv_id": "", "status": "error",
                    "bulk": true,
                    "message": e
                }),
            );
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn cancel_arxiv_analysis() -> Result<(), String> {
    arxiv::cancel_analysis();
    Ok(())
}

// ── M8: Add to library ───────────────────────────────────────────────────────

#[tauri::command]
pub async fn add_arxiv_to_library(
    arxiv_id: String,
    force: Option<bool>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ImportResult, String> {
    let root = get_root(&state)?;
    arxiv::add_to_library(&root, &arxiv_id, &app, force.unwrap_or(false)).await
}

// ── URL-based arXiv import ────────────────────────────────────────────────────

/// Generic URL import: auto-detects arXiv or OpenReview by URL pattern.
#[tauri::command]
pub async fn import_paper_url(
    url: String,
    collection_id: String,
    force: Option<bool>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ImportResult, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    collections::ensure_collection_can_receive_papers(&root, &collection_id)?;
    url_import::import_by_url(&root, &url, &collection_id, &app, force.unwrap_or(false)).await
}

// Keep old command for backward compat
#[tauri::command]
pub async fn import_arxiv_url(
    url: String,
    collection_id: String,
    force: Option<bool>,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<ImportResult, String> {
    let root = get_root(&state)?;
    collections::ensure_collection_can_receive_papers(&root, &collection_id)?;
    arxiv::import_by_url(&root, &url, &collection_id, &app, force.unwrap_or(false)).await
}

/// Check whether an already-imported paper (given its slug) duplicates another
/// paper already in the library. Used by the local-PDF/ebook import pipeline
/// once metadata has been extracted, to prompt the user before finalizing.
#[tauri::command]
pub async fn find_duplicate_paper(
    slug: String,
    exclude_slugs: Option<Vec<String>>,
    expected_root: Option<String>,
    state: State<'_, LibraryRoot>,
) -> Result<Option<serde_json::Value>, String> {
    let root = note_root(&state, expected_root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let meta = paper::read_meta(&root, &slug)?;
        Ok(arxiv::find_duplicate_excluding(
            &root, meta.arxiv_id.as_deref(), meta.doi.as_deref(), &meta.title, Some(&slug),
            &exclude_slugs.unwrap_or_default(),
        ).map(|hit| serde_json::json!({ "existingSlug": hit.slug, "title": hit.title, "incomingId": meta.id })))
    }).await.map_err(|e| e.to_string())?
}

// ── Shell / Finder ────────────────────────────────────────────────────────────

#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let lower = url.trim().to_lowercase();
    if !lower.starts_with("https://") && !lower.starts_with("http://") {
        return Err(format!("Blocked: only http/https URLs are allowed (got: {url})"));
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // A URL query string legitimately contains '&', which `cmd` would treat
        // as a command separator if the URL were an unquoted token. Build the
        // command line ourselves so the URL is a single quoted argument, and
        // reject the characters that could break out of those quotes (none of
        // which are valid in the already scheme-checked http(s) URL).
        if url.contains('"') || url.contains('\n') || url.contains('\r') {
            return Err("Blocked: URL contains invalid characters".to_string());
        }
        std::process::Command::new("cmd")
            .raw_arg(format!("/c start \"\" \"{url}\""))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Reveal `path` in the OS file manager. Private: callers must confine `path`
/// to a trusted location (e.g. inside the library) before invoking.
fn reveal_path_in_finder(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("explorer")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open")
        .arg(path)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn open_in_finder(path: String, state: State<'_, LibraryRoot>) -> Result<(), String> {
    // Confine to the current library root. Every legitimate caller passes a
    // path returned by get_*_folder_path (all under the library), so this is
    // transparent to normal use while blocking a compromised frontend from
    // using this command to open — and thus launch, via the OS default
    // handler — arbitrary files or apps elsewhere on the system.
    let root = get_root(&state)?;
    let canonical_root =
        std::fs::canonicalize(&root).map_err(|e| format!("Resolve library root: {e}"))?;
    let canonical_target =
        std::fs::canonicalize(&path).map_err(|e| format!("Resolve path: {e}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Refused: path is outside the library".to_string());
    }
    reveal_path_in_finder(&path)
}

// ── M9: Canvas ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn open_canvas_window(app: tauri::AppHandle) -> Result<(), String> {
    canvas::open_canvas_window(&app)
}

#[tauri::command]
pub async fn save_canvas_window_size(
    width: f64,
    height: f64,
    app: tauri::AppHandle,
) -> Result<(), String> {
    canvas::save_canvas_window_size(&app, width, height);
    Ok(())
}

#[tauri::command]
pub async fn list_canvases(state: State<'_, LibraryRoot>) -> Result<Vec<CanvasIndexEntry>, String> {
    let root = get_root(&state)?;
    canvas::list_canvases(&root)
}

#[tauri::command]
pub async fn create_canvas(state: State<'_, LibraryRoot>, name: String) -> Result<Canvas, String> {
    let root = get_root(&state)?;
    canvas::create_canvas(&root, name)
}

#[tauri::command]
pub async fn get_canvas(state: State<'_, LibraryRoot>, id: String) -> Result<Canvas, String> {
    let root = get_root(&state)?;
    canvas::get_canvas(&root, &id)
}

/// Returns the canvas's new `updated_at`, which the caller must use as the base
/// for its next save. Errors with `CANVAS_CONFLICT` when another machine's newer
/// version is on disk — the caller reloads instead of clobbering it.
#[tauri::command]
pub async fn save_canvas(state: State<'_, LibraryRoot>, canvas_data: Canvas) -> Result<String, String> {
    let root = get_root(&state)?;
    canvas::save_canvas(&root, canvas_data)
}

#[tauri::command]
pub async fn rename_canvas(
    state: State<'_, LibraryRoot>,
    id: String,
    new_name: String,
) -> Result<(), String> {
    let root = get_root(&state)?;
    canvas::rename_canvas(&root, &id, new_name)
}

#[tauri::command]
pub async fn delete_canvas(state: State<'_, LibraryRoot>, id: String) -> Result<(), String> {
    let root = get_root(&state)?;
    canvas::delete_canvas(&root, &id)
}

/// A canvas's own AI conversations, stored beside the canvas so they follow it
/// — the same arrangement papers have.
#[tauri::command]
pub async fn get_canvas_ai_conversations(
    state: State<'_, LibraryRoot>,
    canvas_id: String,
) -> Result<serde_json::Value, String> {
    let root = get_root(&state)?;
    canvas::read_ai_conversations(&root, &canvas_id)
}

#[tauri::command]
pub async fn save_canvas_ai_conversations(
    state: State<'_, LibraryRoot>,
    canvas_id: String,
    conversations: serde_json::Value,
    tombstones: Option<serde_json::Value>,
    expected_root: Option<String>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    if expected_root.as_deref().is_some_and(|expected| expected != root) {
        return Err("Library changed during canvas conversation save".into());
    }
    let tombstones = tombstones.unwrap_or_else(|| serde_json::json!([]));
    canvas::write_ai_conversations(&root, &canvas_id, &conversations, &tombstones)
}

#[tauri::command]
pub async fn get_node_display_content(
    state: State<'_, LibraryRoot>,
    paper_id: String,
    source: String,
) -> Result<String, String> {
    let root = get_root(&state)?;
    canvas::get_node_display_content(&root, &paper_id, &source)
}

/// Fetch available endpoints (providers) for an OpenRouter model.
/// Returns raw JSON from GET https://openrouter.ai/api/v1/models/{model_id}/endpoints
#[tauri::command]
pub async fn fetch_openrouter_endpoints(
    state: State<'_, LibraryRoot>,
    provider_id: String,
    model_id: String,
) -> Result<serde_json::Value, String> {
    let root = get_root(&state)?;
    let api_key = ai_manager::get_api_key(&root, &provider_id)
        .ok_or_else(|| "No API key configured for this provider".to_string())?;
    let url = format!(
        "https://openrouter.ai/api/v1/models/{}/endpoints",
        model_id.trim()
    );
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Build client: {e}"))?;
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {api_key}"))
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if status >= 400 {
        return Err(format!("OpenRouter API error {status}: {text}"));
    }
    serde_json::from_str(&text).map_err(|e| format!("Invalid JSON: {e}"))
}

#[tauri::command]
pub async fn set_canvas_notes(
    state: State<'_, LibraryRoot>,
    slug: String,
    note_ids: Vec<String>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    let mut meta = paper::read_meta(&root, &slug)?;
    meta.canvas_notes = note_ids;
    paper::write_meta(&root, &slug, &meta)?;
    refresh_search_index(&root, &slug);
    Ok(())
}

#[tauri::command]
pub async fn get_canvas_settings(state: State<'_, LibraryRoot>) -> Result<CanvasSettings, String> {
    let root = get_root(&state)?;
    Ok(canvas::read_canvas_settings(&root))
}

#[tauri::command]
pub async fn save_canvas_settings(
    state: State<'_, LibraryRoot>,
    settings: CanvasSettings,
) -> Result<(), String> {
    let root = get_root(&state)?;
    canvas::write_canvas_settings(&root, &settings)
}

// ── M10: Canvas Enhance ──────────────────────────────────────────────────────

#[tauri::command]
pub async fn suggest_canvas_edges(
    state: State<'_, LibraryRoot>,
    canvas_id: String,
    source: String,
    ai_provider_id: Option<String>,
    ai_model_id: Option<String>,
) -> Result<Vec<SuggestedEdge>, String> {
    let root = get_root(&state)?;
    canvas_enhance::suggest_canvas_edges(&root, &canvas_id, &source, ai_provider_id, ai_model_id)
        .await
}

#[tauri::command]
pub async fn compute_canvas_layout(
    state: State<'_, LibraryRoot>,
    canvas_id: String,
    layout: String,
    direction: String,
) -> Result<Vec<NodePosition>, String> {
    let root = get_root(&state)?;
    canvas_enhance::compute_canvas_layout(&root, &canvas_id, &layout, &direction)
}

#[tauri::command]
pub async fn export_canvas_image(
    format: String,
    image_data: String,
    save_path: String,
) -> Result<String, String> {
    canvas_enhance::export_canvas_image(&format, &image_data, &save_path)
}

// ── Helpers ───────────────────────────────────────────────────────────────────

fn refresh_search_index(root: &str, slug: &str) {
    if let Err(e) = search::index_paper(root, slug) {
        eprintln!("[search] refresh {slug}: {e}");
    }
}

fn get_root(state: &State<'_, LibraryRoot>) -> Result<String, String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or_else(|| "No library is currently open".to_string())
}

fn persist_library_path(app: &tauri::AppHandle, path: &str) {
    use tauri_plugin_store::StoreExt;
    if let Ok(store) = app.store("settings.json") {
        store.set("last_library", serde_json::json!(path));
        let _ = store.save();
    }
}

fn load_stored_library_path(app: &tauri::AppHandle) -> Option<String> {
    use tauri_plugin_store::StoreExt;
    let store = app.store("settings.json").ok()?;
    store
        .get("last_library")
        .and_then(|v| v.as_str().map(|s| s.to_string()))
}

// ── Library size ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_library_size(state: State<'_, LibraryRoot>) -> Result<u64, String> {
    let root = get_root(&state)?;
    fn dir_size(path: &std::path::Path) -> u64 {
        let Ok(entries) = std::fs::read_dir(path) else { return 0 };
        entries.flatten().fold(0u64, |acc, entry| {
            let p = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&p) else { return acc };
            if meta.is_dir() { acc + dir_size(&p) } else { acc + meta.len() }
        })
    }
    Ok(dir_size(std::path::Path::new(&root)))
}

// ── Token usage ───────────────────────────────────────────────────────────────

#[tauri::command(async)]
pub fn get_token_usage(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::token_usage::UsageRecord>, String> {
    let root = get_root(&state)?;
    Ok(crate::token_usage::get_all(&root))
}

#[tauri::command(async)]
pub fn clear_token_usage(state: State<'_, LibraryRoot>) -> Result<(), String> {
    let root = get_root(&state)?;
    crate::token_usage::clear(&root)
}

// ── Activity log ─────────────────────────────────────────────────────────────
// Storage + the per-device CRDT merge live in `crate::activity`; these are thin
// command wrappers. See that module for why a plain overwrite lost data across
// machines and how the merge fixes it.

#[tauri::command(async)]
pub fn get_activity_log(root: String) -> Result<serde_json::Value, String> {
    Ok(crate::activity::read_log(&root))
}

#[tauri::command(async)]
pub fn save_activity_log(
    root: String,
    device_id: String,
    data: serde_json::Value,
    app: tauri::AppHandle,
) -> Result<(), String> {
    // These commands used to run on the main thread, one at a time. Off it, two
    // windows' saves could interleave their read-merge-write.
    static SAVE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SAVE.lock().unwrap_or_else(|e| e.into_inner());
    crate::activity::save_log(&root, &device_id, &data)?;
    let _ = app.emit("activity-log-saved", serde_json::json!({"root":root,"writer":device_id}));
    Ok(())
}

/// A stable, machine-local id used to slot this device's activity so a synced
/// library never loses another machine's reading time.
#[tauri::command]
pub fn get_device_id(app: tauri::AppHandle) -> Result<String, String> {
    crate::activity::device_id(&app)
}

// ── Per-library UI state ─────────────────────────────────────────────────────

fn ui_state_path(root: &str) -> std::path::PathBuf {
    std::path::Path::new(root).join(".argus").join("ui_state.json")
}

/// Off the main thread these commands can overlap; a patch must not interleave
/// with another write.
static UI_STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock_ui_state() -> std::sync::MutexGuard<'static, ()> {
    UI_STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[tauri::command(async)]
pub fn get_library_ui_state(root: String) -> Result<serde_json::Value, String> {
    let _guard = lock_ui_state();
    read_library_ui_state(&root)
}

fn read_library_ui_state(root: &str) -> Result<serde_json::Value, String> {
    let path = ui_state_path(root);
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("Read ui_state.json: {e}"))?;
    serde_json::from_str(&content).map_err(|e| format!("Parse ui_state.json: {e}"))
}

#[tauri::command(async)]
pub fn save_library_ui_state(root: String, state: serde_json::Value) -> Result<(), String> {
    let _guard = lock_ui_state();
    write_library_ui_state(&root, &state)
}

fn write_library_ui_state(root: &str, state: &serde_json::Value) -> Result<(), String> {
    let argus_dir = std::path::Path::new(root).join(".argus");
    std::fs::create_dir_all(&argus_dir).map_err(|e| format!("Create .argus: {e}"))?;
    let content =
        serde_json::to_string_pretty(state).map_err(|e| format!("Serialize ui_state.json: {e}"))?;
    crate::fsutil::atomic_write_str(&argus_dir.join("ui_state.json"), &content)
        .map_err(|e| format!("Write ui_state.json: {e}"))
}

#[tauri::command(async)]
pub fn patch_library_ui_state(root: String, patch: serde_json::Value) -> Result<(), String> {
    let _guard = lock_ui_state();
    let mut state = read_library_ui_state(&root).unwrap_or_else(|_| serde_json::json!({}));
    if !state.is_object() {
        state = serde_json::json!({});
    }
    if let (Some(target), Some(source)) = (state.as_object_mut(), patch.as_object()) {
        for (key, value) in source {
            target.insert(key.clone(), value.clone());
        }
    }
    write_library_ui_state(&root, &state)
}

// ── Folder paths ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn get_canvases_folder_path(state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    let path = std::path::Path::new(&root).join("canvases");
    std::fs::create_dir_all(&path).map_err(|e| format!("Create canvases folder: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn get_snippets_folder_path(state: State<'_, LibraryRoot>) -> Result<String, String> {
    let root = get_root(&state)?;
    let path = std::path::Path::new(&root).join("snippets");
    std::fs::create_dir_all(&path).map_err(|e| format!("Create snippets folder: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

// ── Snippet Library ───────────────────────────────────────────────────────────

#[tauri::command(async)]
pub fn list_snippet_libraries(
    state: State<'_, LibraryRoot>,
) -> Result<Vec<crate::models::SnippetLibrary>, String> {
    let root = get_root(&state)?;
    snippets::list_snippet_libraries(&root)
}

#[tauri::command(async)]
pub fn create_snippet_library(
    state: State<'_, LibraryRoot>,
    name: String,
    emoji: Option<String>,
) -> Result<crate::models::SnippetLibrary, String> {
    let root = get_root(&state)?;
    snippets::create_snippet_library(&root, name, emoji)
}

#[tauri::command(async)]
pub fn rename_snippet_library(
    state: State<'_, LibraryRoot>,
    id: String,
    name: String,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::rename_snippet_library(&root, &id, name)
}

#[tauri::command(async)]
pub fn update_snippet_library_emoji(
    state: State<'_, LibraryRoot>,
    id: String,
    emoji: Option<String>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::update_snippet_library_emoji(&root, &id, emoji)
}

#[tauri::command(async)]
pub fn delete_snippet_library(
    state: State<'_, LibraryRoot>,
    id: String,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::delete_snippet_library(&root, &id)
}

#[tauri::command(async)]
pub fn get_snippets(
    state: State<'_, LibraryRoot>,
    library_id: String,
) -> Result<Vec<crate::models::Snippet>, String> {
    let root = get_root(&state)?;
    snippets::get_snippets(&root, &library_id)
}

#[tauri::command(async)]
pub fn add_snippet(
    state: State<'_, LibraryRoot>,
    input: snippets::AddSnippetInput,
) -> Result<crate::models::Snippet, String> {
    let root = get_root(&state)?;
    snippets::add_snippet(&root, input)
}

#[tauri::command(async)]
pub fn update_snippet(
    state: State<'_, LibraryRoot>,
    library_id: String,
    id: String,
    tags: Option<Vec<String>>,
    note: Option<String>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::update_snippet(&root, &library_id, &id, tags, note)
}

#[tauri::command(async)]
pub fn delete_snippet(
    state: State<'_, LibraryRoot>,
    library_id: String,
    id: String,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::delete_snippet(&root, &library_id, &id)
}

#[tauri::command(async)]
pub fn move_snippet(
    state: State<'_, LibraryRoot>,
    id: String,
    target_library_id: String,
) -> Result<crate::models::Snippet, String> {
    let root = get_root(&state)?;
    snippets::move_snippet(&root, &id, &target_library_id)
}

// ── File export ───────────────────────────────────────────────────────────────
/// Write bytes to a user-chosen export path.
///
/// This is a generic write primitive exposed to the webview, so it is restricted
/// to known export file types as defence-in-depth: even if some content-injection
/// bug let attacker-controlled script reach this command, it cannot be used to
/// drop an executable, shell profile, or config file at an arbitrary path.
#[tauri::command(async)]
pub fn write_bytes_to_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    const ALLOWED_EXT: &[&str] = &[
        "pdf", "png", "jpg", "jpeg", "webp", "svg", "gif", "json", "csv", "md",
        "txt", "bib", "bibtex", "html",
        // What the media studio produces: speech, sound design and music. All
        // inert media types, same as the image formats above.
        "mp3", "wav", "flac", "opus", "ogg",
    ];
    if path.is_empty() || path.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Refused: invalid export path".to_string());
    }
    let ext = std::path::Path::new(&path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext {
        Some(e) if ALLOWED_EXT.contains(&e.as_str()) => {}
        _ => return Err("Refused: unsupported export file type".to_string()),
    }
    // Refuse to follow a symlink at the destination: otherwise a pre-planted
    // link could redirect the write to overwrite a file outside the intended
    // export location.
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err("Refused: export target is a symlink".to_string());
        }
    }
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())
}

#[tauri::command(async)]
pub fn migrate_snippets_from_localstorage(
    state: State<'_, LibraryRoot>,
    libraries: Vec<crate::models::SnippetLibrary>,
    snippets_by_library: Vec<(String, Vec<crate::models::Snippet>)>,
) -> Result<(), String> {
    let root = get_root(&state)?;
    snippets::migrate_from_localstorage(&root, libraries, snippets_by_library)
}

// ── MCP server ───────────────────────────────────────────────────────────────
//
// The server itself runs as a separate stdio process the MCP client launches
// (`Argus --mcp-stdio`); these commands only report and flip the on/off switch
// it reads from disk. See `crate::mcp`.

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
}

#[tauri::command]
pub async fn mcp_get_status(app: tauri::AppHandle) -> Result<McpStatus, String> {
    Ok(McpStatus {
        enabled: crate::mcp::read_settings(&app).enabled,
    })
}

#[tauri::command]
pub async fn mcp_set_enabled(enabled: bool, app: tauri::AppHandle) -> Result<McpStatus, String> {
    crate::mcp::write_settings(&app, &crate::mcp::McpSettings { enabled })?;
    Ok(McpStatus { enabled })
}

#[tauri::command]
pub async fn mcp_get_client_config() -> Result<crate::mcp::ClientConfig, String> {
    Ok(crate::mcp::client_config())
}

// ── Agent mode (智能问答) ─────────────────────────────────────────────────────

/// The round budget and the external MCP servers, plus the read-only facts the
/// settings tab shows about the built-in server.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettingsView {
    #[serde(flatten)]
    pub settings: crate::mcp::client::AgentSettings,
    /// How many tools the built-in library server contributes.
    pub builtin_tool_count: usize,
    /// Default task/tool instructions. Response style is added independently,
    /// so copying these into a custom prompt does not pin the old style.
    pub default_system_prompt: &'static str,
    pub min_rounds: usize,
    pub max_rounds_limit: usize,
    pub max_servers: usize,
}

#[tauri::command]
pub async fn agent_get_settings(app: tauri::AppHandle) -> Result<AgentSettingsView, String> {
    Ok(AgentSettingsView {
        settings: crate::mcp::client::read_settings(&app),
        builtin_tool_count: crate::mcp::agent::tools().len(),
        default_system_prompt: crate::copilot::DEFAULT_AGENT_SYSTEM_PROMPT,
        min_rounds: crate::copilot::MIN_AGENT_ROUNDS,
        max_rounds_limit: crate::copilot::MAX_AGENT_ROUNDS,
        max_servers: crate::mcp::client::MAX_SERVERS,
    })
}

#[tauri::command]
pub async fn agent_save_settings(
    settings: crate::mcp::client::AgentSettings,
    app: tauri::AppHandle,
) -> Result<AgentSettingsView, String> {
    let previous = crate::mcp::client::read_settings(&app);
    crate::mcp::client::write_settings(&app, &settings)?;
    // The setting is read when a keepalive is armed, which happens at the end of
    // an answer — so switching it off would otherwise leave the current loop
    // pinging for up to an hour, with the indicator still breathing. Turning it
    // off has to mean "stop now", not "stop after the next answer".
    // A style or task-prompt change also makes the old warmed prefix obsolete.
    if !settings.keep_cache_warm
        || previous.response_style != settings.response_style
        || previous.system_prompt.trim() != settings.system_prompt.trim()
    {
        crate::cache_keepalive::disarm_and_announce(&app);
    }
    agent_get_settings(app).await
}

/// Launch one configured server and report what it offers. Nothing is saved —
/// this is the "does this actually work" button.
#[tauri::command]
pub async fn agent_probe_server(
    server: crate::mcp::client::ExternalServer,
) -> Result<crate::mcp::client::ProbeResult, String> {
    Ok(crate::mcp::client::probe(&server).await)
}

/// The built-in tools, for the settings tab's "what can it do" list.
#[tauri::command]
pub async fn agent_list_builtin_tools() -> Result<Vec<crate::mcp::agent::AgentTool>, String> {
    Ok(crate::mcp::agent::tools())
}

#[tauri::command]
pub async fn exa_get_settings(state: State<'_, LibraryRoot>) -> Result<crate::exa::SettingsView, String> {
    let root = get_root(&state)?;
    tokio::task::spawn_blocking(move || crate::exa::settings(&root))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn exa_save_settings(
    enabled: bool,
    api_key: Option<String>,
    clear_key: Option<bool>,
    expected_root: String,
    state: State<'_, LibraryRoot>,
    app: tauri::AppHandle,
) -> Result<crate::exa::SettingsView, String> {
    let root = get_root(&state)?;
    if root != expected_root {
        return Err("文献库已切换，请重新打开 Exa 设置。".into());
    }
    let saved = tokio::task::spawn_blocking(move || crate::exa::save_settings(
        &root, enabled, api_key.as_deref(), clear_key.unwrap_or(false),
    )).await.map_err(|e| e.to_string())??;
    // The next answer's tool surface may differ from the warmed prefix.
    crate::cache_keepalive::disarm_and_announce(&app);
    Ok(saved)
}

/// Stop holding the last agent conversation's prompt cache open.
///
/// Called when the chat window closes. The keepalive also
/// checks for the window itself before every ping, so this is the fast path
/// rather than the guarantee.
#[tauri::command]
pub async fn disarm_cache_keepalive(app: tauri::AppHandle) -> Result<(), String> {
    crate::cache_keepalive::disarm_and_announce(&app);
    Ok(())
}

#[cfg(test)]
mod local_import_tests {
    use super::*;
    struct Fixture { dir: std::path::PathBuf, root: String, collection: String }
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("argus-local-import-{}", uuid::Uuid::new_v4()));
            let library = dir.join("library");
            std::fs::create_dir_all(library.join(".argus")).unwrap();
            let root = library.to_string_lossy().to_string();
            let parent = collections::create_collection(&root, "Books".into(), None).unwrap();
            let collection = collections::create_collection(&root, "Reading".into(), Some(parent.id)).unwrap().id;
            Self { dir, root, collection }
        }
        fn source(&self, name: &str, bytes: &[u8]) -> String {
            let path = self.dir.join(name);
            std::fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into()
        }
    }
    impl Drop for Fixture { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); } }

    #[test]
    fn local_import_batch_preserves_all_uuids_files_and_collection_assignments() {
        let f = Fixture::new();
        let mut threads = Vec::new();
        for index in 0..16 {
            let root = f.root.clone();
            let collection = f.collection.clone();
            let path = if index % 2 == 0 { f.source(&format!("论文{index}.pdf"), b"%PDF-1.7 original content") }
                else { f.source(&format!("图书{index}.txt"), "第一章 开始\n书籍正文。\n第二章 后续\n完整内容。".as_bytes()) };
            threads.push(std::thread::spawn(move || {
                if index % 2 == 0 { import_pdf_file(&root, &path, Some(collection)).unwrap() }
                else { import_ebook_file(&root, &path, Some(collection)).unwrap() }
            }));
        }
        let slugs: std::collections::HashSet<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(slugs.len(), 16);
        let entries = collections::list_papers_in_collection(&f.root, &f.collection).unwrap();
        assert_eq!(entries.len(), 16);
        assert_eq!(entries.iter().map(|p| &p.id).collect::<std::collections::HashSet<_>>().len(), 16);
        for slug in slugs {
            let meta = paper::read_meta(&f.root, &slug).unwrap();
            let dir = paper::paper_dir(&f.root, &slug);
            if ebook::is_ebook_file_type(meta.file_type.as_deref()) {
                assert!(paper::read_status_for(&f.root, &slug).metadata_fetched);
                assert!(paper::read_status_for(&f.root, &slug).text_extracted);
                assert!(std::fs::read_to_string(dir.join("fulltext.txt")).unwrap().contains("完整内容"));
            } else {
                assert_eq!(std::fs::read(metadata::find_pdf_in_dir(&f.root, &slug)).unwrap(), b"%PDF-1.7 original content");
            }
        }
    }

    #[test]
    fn local_import_failure_rolls_back_reserved_folders_and_does_not_hide_a_book_outside_its_collection() {
        let f = Fixture::new();
        let missing = f.dir.join("missing.pdf").to_string_lossy().to_string();
        assert!(import_pdf_file(&f.root, &missing, Some(f.collection.clone())).is_err());
        assert!(paper::list_paper_dirs(&f.root).unwrap().is_empty());
        assert_eq!(std::fs::read_dir(paper::papers_dir(&f.root)).unwrap().count(), 1, "only the Books collection remains");
        let broken = f.source("broken.epub", b"not a ZIP archive");
        assert!(import_ebook_file(&f.root, &broken, Some(f.collection.clone())).is_err());
        let pdf = f.source("valid.pdf", b"%PDF-1.7 preserved original");
        assert!(import_pdf_file(&f.root, &pdf, Some("missing-collection".into())).is_err());
        assert!(paper::list_paper_dirs(&f.root).unwrap().is_empty());
        assert_eq!(std::fs::read(&pdf).unwrap(), b"%PDF-1.7 preserved original");
    }

    #[test]
    fn local_import_supports_long_multibyte_book_titles() {
        let f = Fixture::new();
        // Embedded EPUB/FB2 titles may be much longer than their source filename.
        let title = "中华人民共和国经济社会发展历史研究与未来展望".repeat(15);
        let safe = metadata::sanitize_filename(&title);
        assert!(safe.len() <= 200 && safe.len() > 190);
        let path = f.source(&format!("{safe}.pdf"), b"%PDF-1.7 long Chinese name");
        let slug = import_pdf_file(&f.root, &path, Some(f.collection.clone())).unwrap();
        assert!(metadata::find_pdf_in_dir(&f.root, &slug).exists());
        assert_eq!(collections::list_papers_in_collection(&f.root, &f.collection).unwrap().len(), 1);
    }

    #[test]
    fn opening_the_library_keeps_an_import_that_is_still_copying() {
        let f = Fixture::new();
        let running = paper::reserve_paper_dir(&f.root, &format!("importing_{}", uuid::Uuid::new_v4().simple())).unwrap();
        let left_over = paper::reserve_paper_dir(&f.root, &format!("importing_{}", uuid::Uuid::new_v4().simple())).unwrap();
        let pending = PendingLocalImport::new(&f.root, running.file_name().unwrap().to_str().unwrap(), &running, uuid::Uuid::new_v4());
        remove_interrupted_imports(&f.root);
        assert!(running.exists(), "a running import's folder was removed");
        assert!(!left_over.exists(), "an interrupted import's folder was kept");
        // Once that import ends (here: rolled back), its folder is no longer protected.
        drop(pending);
        assert!(!import_in_progress(&running));
    }

    #[test]
    fn pending_local_import_rolls_back_after_canonical_rename_and_collection_move() {
        let f = Fixture::new();
        let source = f.source("original.txt", "图书内容。".as_bytes());
        let original = import_ebook_file(&f.root, &source, Some(f.collection.clone())).unwrap();
        let meta = paper::read_meta(&f.root, &original).unwrap();
        {
            let dir = paper::reserve_paper_dir(&f.root, "temporary-copy").unwrap();
            let id = uuid::Uuid::new_v4();
            let mut pending = PendingLocalImport::new(&f.root, "temporary-copy", &dir, id);
            let mut copy = meta.clone(); copy.id = id.to_string();
            paper::write_meta(&f.root, "temporary-copy", &copy).unwrap();
            let renamed = metadata::rename_folder(&f.root, "temporary-copy").unwrap();
            pending.slug = renamed.clone();
            collections::move_paper_to_collection(&f.root, &copy.id, &f.collection).unwrap();
            // Simulate a late persistence error: the uncommitted guard drops.
        }
        assert_eq!(paper::list_paper_dirs(&f.root).unwrap().len(), 1);
        assert_eq!(paper::read_meta(&f.root, &original).unwrap().id, meta.id);
        assert_eq!(collections::read_collections(&f.root).assignments.len(), 1);
    }
}
