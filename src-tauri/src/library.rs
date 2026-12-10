use std::collections::HashMap;
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::ai_summary;
use crate::models::{normalize_import_source, IndexFile, LibraryConfig, PaperIndexEntry};
use crate::paper;

fn mkdir_if_missing(path: &std::path::Path) -> Result<(), String> {
    if !path.exists() {
        std::fs::create_dir_all(path)
            .map_err(|e| format!("Failed to create directory {}: {e}", path.display()))?;
    }
    Ok(())
}

fn file_mtime(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        // Edits within one second must invalidate the metadata cache too.
        // Old second-based cache entries naturally miss once after upgrading.
        .and_then(|d| u64::try_from(d.as_nanos()).ok())
        .unwrap_or(0)
}

fn synced_status(root: &str, slug: &str, paper_path: &Path) -> crate::models::PaperStatus {
    let mut status = paper::read_status(paper_path);
    if !paper_path.join(".status.json").exists() {
        // The default is stamped "now"; keep the entry identical between scans
        // so an unchanged library neither rewrites index.json nor patches rows.
        status.last_updated.clear();
    }
    let has_ai_summary = ai_summary::has_summary(root, slug);
    if status.ai_summary_done != has_ai_summary {
        status.ai_summary_done = has_ai_summary;
        status.last_updated = chrono::Utc::now().to_rfc3339();
        let _ = paper::write_status(root, slug, &status);
    }
    status
}

/// Open (or initialize) a library at `root`.
///
/// Idempotent: ensures the library folders exist, then reads or creates config.
pub fn open_library(root: &str) -> Result<LibraryConfig, String> {
    let root_path = Path::new(root);
    let argus_dir = root_path.join(".argus");
    let config_path = argus_dir.join("config.json");

    mkdir_if_missing(&argus_dir)?;
    mkdir_if_missing(&root_path.join("papers"))?;
    mkdir_if_missing(&root_path.join("canvases"))?;
    mkdir_if_missing(&root_path.join("inbox"))?;
    mkdir_if_missing(&root_path.join("writing"))?;

    if config_path.exists() {
        let content = std::fs::read_to_string(&config_path)
            .map_err(|e| format!("Failed to read config.json: {e}"))?;
        return serde_json::from_str(&content)
            .map_err(|e| format!("Failed to parse config.json: {e}"));
    }

    let config = LibraryConfig {
        version: "1.0.0".to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
    };
    let content = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    crate::fsutil::atomic_write_str(&config_path, &content)
        .map_err(|e| format!("Failed to write config.json: {e}"))?;

    Ok(config)
}

/// Read the on-disk index.json cache without touching any paper directories.
/// Returns an empty list if the cache is missing or unreadable — never fails.
pub fn load_library_cache(root: &str) -> Vec<PaperIndexEntry> {
    let index_path = Path::new(root).join(".argus").join("index.json");
    let content = match std::fs::read_to_string(&index_path) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    match serde_json::from_str::<IndexFile>(&content) {
        Ok(f) => f.papers,
        Err(e) => {
            eprintln!("[cache] corrupt index.json: {e}");
            Vec::new()
        }
    }
}

/// Incremental scan of `papers/` — only re-reads meta.json when its mtime changed.
///
/// Algorithm:
/// 1. Load existing index.json into a HashMap keyed by slug.
/// 2. Enumerate paper directories (one readdir).
/// 3. For each dir: stat meta.json; if mtime matches the cached entry → skip the read,
///    but always re-read .status.json (status changes independently of meta).
/// 4. Drop entries whose directories no longer exist.
/// 5. Persist the updated index.json.
pub fn scan_library(root: &str) -> Result<Vec<PaperIndexEntry>, String> {
    // ── Step 1: Load existing cache ──────────────────────────────────────────
    let index_path = Path::new(root).join(".argus").join("index.json");
    let mut cache: HashMap<String, PaperIndexEntry> = HashMap::new();
    let previous = std::fs::read_to_string(&index_path).ok();
    if let Some(content) = &previous {
        if let Ok(index_file) = serde_json::from_str::<IndexFile>(content) {
            for entry in index_file.papers {
                cache.insert(entry.slug.clone(), entry);
            }
        }
    }

    // ── Step 2: Walk paper directories ───────────────────────────────────────
    let mut entries: Vec<PaperIndexEntry> = Vec::new();

    for (slug, path) in paper::list_paper_dirs(root)? {
        let meta_path = path.join("meta.json");
        let mut current_mtime = file_mtime(&meta_path);

        // ── Step 3a: Cache hit — meta unchanged, refresh status only ─────────
        if let Some(cached) = cache.get(&slug) {
            let cached_source_valid = matches!(
                cached.import_source.as_deref(),
                Some("file") | Some("arxiv") | Some("url")
            );
            if cached.meta_mtime > 0
                && cached.meta_mtime == current_mtime
                && cached_source_valid
                && cached.has_bibtex.is_some()
            {
                let mut entry = cached.clone();
                entry.status = synced_status(root, &slug, &path);
                entries.push(entry);
                continue;
            }
        }

        // ── Step 3b: Cache miss / meta changed — full re-read ─────────────
        let meta_content = match std::fs::read_to_string(&meta_path) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("[scan] missing meta.json for {slug}: {e}");
                continue;
            }
        };
        let mut meta: crate::models::PaperMeta = match serde_json::from_str(&meta_content) {
            Ok(m) => m,
            Err(e) => {
                eprintln!("[scan] corrupt meta.json for {slug}: {e}");
                continue;
            }
        };
        let import_source =
            normalize_import_source(meta.import_source.as_deref(), meta.arxiv_id.as_deref());
        if meta.import_source.as_deref() != Some(import_source.as_str()) {
            meta.import_source = Some(import_source.clone());
            if let Err(e) = paper::write_meta(root, &slug, &meta) {
                eprintln!("[scan] failed to backfill import_source for {slug}: {e}");
            } else {
                current_mtime = file_mtime(&meta_path);
            }
        }

        let status = synced_status(root, &slug, &path);
        let has_bibtex = Some(meta.bibtex.as_deref().is_some_and(|b| !b.trim().is_empty()));
        entries.push(PaperIndexEntry {
            slug,
            id: meta.id,
            title: meta.title,
            authors: meta.authors,
            year: meta.year,
            venue: meta.venue,
            tags: meta.tags,
            status,
            added_at: meta.added_at,
            reading_status: meta.reading_status,
            meta_mtime: current_mtime,
            import_source: Some(import_source),
            cite_count: meta.cite_count,
            file_type: meta.file_type,
            related_ids: meta.related_ids,
            has_bibtex,
        });
    }

    // ── Step 5: Persist updated index ────────────────────────────────────────
    let index_file = IndexFile {
        papers: entries.clone(),
    };
    // Scans run every minute in each window and on every focus. Rewriting an
    // unchanged index would upload it again on a synced library each time.
    if let Ok(content) = serde_json::to_string_pretty(&index_file) {
        if previous.as_deref() == Some(content.as_str()) {
            return Ok(entries);
        }
        if let Err(e) = crate::fsutil::atomic_write_str(&index_path, &content) {
            eprintln!("[scan] failed to write index.json: {e}");
        }
    }

    Ok(entries)
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use std::fs::{File, FileTimes};
    use std::path::PathBuf;
    use std::time::Duration;

    struct TestLibrary(PathBuf);
    impl TestLibrary {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("argus-meta-cache-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join(".argus")).unwrap();
            std::fs::create_dir_all(root.join("papers/paper")).unwrap();
            Self(root)
        }
        fn root(&self) -> &str { self.0.to_str().unwrap() }
        fn write_title(&self, title: &str, nanos: u32) {
            let meta = serde_json::from_value(serde_json::json!({
                "id": "test-id", "title": title, "authors": ["Author"], "tags": [],
                "added_at": "2026-01-01T00:00:00Z", "reading_status": "unread", "import_source": "file"
            })).unwrap();
            paper::write_meta(self.root(), "paper", &meta).unwrap();
            let path = self.0.join("papers/paper/meta.json");
            File::options().write(true).open(path).unwrap().set_times(
                FileTimes::new().set_modified(UNIX_EPOCH + Duration::new(1_800_000_000, nanos))
            ).unwrap();
        }
    }
    impl Drop for TestLibrary {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn rapid_title_edits_invalidate_warm_metadata_cache() {
        let lib = TestLibrary::new();
        let mut last_stamp = 0;
        for (title, nanos) in [("Title A", 100_000_000), ("Title B", 200_000_000), ("Title C", 200_500_000)] {
            // Same-sized titles, all within one second (the last two within
            // one millisecond), with a warm persisted index between each edit.
            lib.write_title(title, nanos);
            let fresh = scan_library(lib.root()).unwrap();
            assert_eq!(fresh.len(), 1);
            assert_eq!(fresh[0].title, title);
            assert_ne!(fresh[0].meta_mtime, last_stamp);
            last_stamp = fresh[0].meta_mtime;
            assert_eq!(scan_library(lib.root()).unwrap()[0].title, title);
        }
    }

    #[test]
    fn unchanged_scan_leaves_the_index_file_alone() {
        let lib = TestLibrary::new();
        lib.write_title("Title", 100_000_000);
        scan_library(lib.root()).unwrap();
        let index = lib.0.join(".argus/index.json");
        let stamp = UNIX_EPOCH + Duration::new(1_700_000_000, 0);
        File::options().write(true).open(&index).unwrap().set_times(FileTimes::new().set_modified(stamp)).unwrap();
        scan_library(lib.root()).unwrap();
        assert_eq!(std::fs::metadata(&index).unwrap().modified().unwrap(), stamp);
        // A real change is still written.
        lib.write_title("Changed", 300_000_000);
        scan_library(lib.root()).unwrap();
        assert_ne!(std::fs::metadata(&index).unwrap().modified().unwrap(), stamp);
        assert!(std::fs::read_to_string(&index).unwrap().contains("Changed"));
    }

    #[test]
    fn legacy_second_precision_cache_is_rebuilt() {
        let lib = TestLibrary::new();
        lib.write_title("Current title", 100_000_000);
        let mut cached = scan_library(lib.root()).unwrap();
        cached[0].title = "Outdated title".into();
        cached[0].meta_mtime = 1_800_000_000;
        std::fs::write(lib.0.join(".argus/index.json"), serde_json::to_string(&IndexFile { papers: cached }).unwrap()).unwrap();
        assert_eq!(scan_library(lib.root()).unwrap()[0].title, "Current title");
    }
}

#[cfg(test)]
mod scan_bench {
    //! Opt-in timing harness (`cargo test --lib scan_bench -- --ignored --nocapture`).
    //! Not a correctness test — it exists so the cost of reacting to an external
    //! change can be checked against a realistic library size rather than guessed.
    use std::path::PathBuf;
    use std::time::Instant;

    fn make_library(n: usize) -> PathBuf {
        make_library_in(n, false)
    }

    /// `nested`: every paper inside one of 20 collections, as imports file them.
    fn make_library_in(n: usize, nested: bool) -> PathBuf {
        let root = std::env::temp_dir()
            .join(format!("argus-scan-bench-{}", uuid::Uuid::new_v4().simple()));
        // Without this the index.json write fails and the second scan silently
        // re-reads every meta.json — i.e. it would not measure the cached path.
        std::fs::create_dir_all(root.join(".argus")).unwrap();
        for i in 0..n {
            let parent = if nested { root.join("papers").join(format!("collection{:02}", i % 20)) } else { root.join("papers") };
            let dir = parent.join(format!("paper{i:05}"));
            std::fs::create_dir_all(&dir).unwrap();
            let meta = serde_json::json!({
                "id": format!("id{i}"),
                "title": format!("A Study of Things Number {i}"),
                "authors": ["Ann Author", "Bo Buthor"],
                "year": 2020,
                "doi": null, "arxiv_id": null, "venue": "Some Venue",
                "tags": ["ml", "nlp"],
                "added_at": "2024-01-01T00:00:00Z",
                "original_filename": null,
                "reading_status": "unread",
            });
            std::fs::write(dir.join("meta.json"), serde_json::to_string(&meta).unwrap()).unwrap();
            std::fs::write(dir.join(".status.json"), r#"{"has_text":true}"#).unwrap();
        }
        root
    }

    #[test]
    #[ignore]
    fn time_scan_at_realistic_sizes() {
        for n in [100usize, 500, 2000, 5000] {
            let root = make_library(n);
            let r = root.to_str().unwrap();

            let t0 = Instant::now();
            let cold = super::scan_library(r).unwrap();
            let cold_ms = t0.elapsed().as_secs_f64() * 1000.0;

            let t1 = Instant::now();
            let warm = super::scan_library(r).unwrap();
            let warm_ms = t1.elapsed().as_secs_f64() * 1000.0;

            assert_eq!(cold.len(), n);
            assert_eq!(warm.len(), n);
            println!(
                "{n:>5} papers | cold(first scan) {cold_ms:>8.1}ms | warm(mtime cache hit) {warm_ms:>8.1}ms",
            );
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[test]
    #[ignore]
    fn time_scan_with_papers_in_collections() {
        for n in [100usize, 500, 2000] {
            let root = make_library_in(n, true);
            let r = root.to_str().unwrap();
            super::scan_library(r).unwrap();
            let t = Instant::now();
            assert_eq!(super::scan_library(r).unwrap().len(), n);
            println!("{n:>5} papers in collections | warm scan {:>9.1}ms", t.elapsed().as_secs_f64() * 1000.0);
            let _ = std::fs::remove_dir_all(&root);
        }
    }
}
