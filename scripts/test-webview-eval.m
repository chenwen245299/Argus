// Runs a test page in the real system WKWebView — the engine Argus runs on —
// and prints, as JSON, what the page's script resolves to.
// Usage: webview-eval <url> <ready-expression> <async-function-body> [snapshot.png]
// Driven by scripts/webview-eval.mjs; no app, library or network access.
#import <AppKit/AppKit.h>
#import <WebKit/WebKit.h>

static BOOL finished;
static id payload;

@interface Receiver : NSObject <WKScriptMessageHandler>
@end
@implementation Receiver
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    payload = message.body;
    finished = YES;
}
@end

static void spin(void) {
    [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc < 4) return 2;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSRect frame = NSMakeRect(0, 0, 1300, 900);
        NSWindow *window = [[NSWindow alloc] initWithContentRect:NSOffsetRect(frame, -3000, -3000)
                                                       styleMask:NSWindowStyleMaskTitled
                                                         backing:NSBackingStoreBuffered
                                                           defer:NO];
        WKWebViewConfiguration *config = [WKWebViewConfiguration new];
        Receiver *receiver = [Receiver new];
        [config.userContentController addScriptMessageHandler:receiver name:@"done"];
        // Page errors, reported if the run times out.
        [config.userContentController addUserScript:[[WKUserScript alloc]
            initWithSource:@"window.__webviewErrors = []; "
                            "addEventListener('error', e => __webviewErrors.push(String(e.message))); "
                            "addEventListener('unhandledrejection', e => __webviewErrors.push(String(e.reason && e.reason.stack || e.reason)));"
            injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
        WKWebView *webView = [[WKWebView alloc] initWithFrame:frame configuration:config];
        // The window sits off-screen so nothing appears on the desktop; WebKit would
        // treat it as occluded and pause animation frames, which page rendering waits on.
        SEL occlusion = NSSelectorFromString(@"_setWindowOcclusionDetectionEnabled:");
        if ([webView respondsToSelector:occlusion]) {
            void (*setEnabled)(id, SEL, BOOL) = (void (*)(id, SEL, BOOL))[webView methodForSelector:occlusion];
            setEnabled(webView, occlusion, NO);
        }
        window.contentView = webView;
        [window orderFront:nil];
        [webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@(argv[1])]]];

        NSString *ready = @(argv[2]);
        // The body may await; whatever it returns (or throws) comes back as the message.
        NSString *script = [NSString stringWithFormat:
            @"(async () => { %@ })().then(value => webkit.messageHandlers.done.postMessage(value ?? null), "
             "error => webkit.messageHandlers.done.postMessage({ error: String(error && error.stack || error) })); 0",
            @(argv[3])];
        __block BOOL started = NO, checking = NO;
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:40];
        while (!finished && deadline.timeIntervalSinceNow > 0) {
            spin();
            if (started || checking) continue;
            checking = YES;
            [webView evaluateJavaScript:ready completionHandler:^(id value, NSError *error) {
                checking = NO;
                if (started || ![value boolValue]) return;
                started = YES;
                [webView evaluateJavaScript:script completionHandler:^(id result, NSError *scriptError) {
                    if (scriptError) {
                        payload = @{ @"error": scriptError.localizedDescription };
                        finished = YES;
                    }
                }];
            }];
        }
        if (!finished) {
            __block NSString *state = nil;
            [webView evaluateJavaScript:@"JSON.stringify({ errors: window.__webviewErrors, text: document.body && document.body.innerText.slice(0, 400) })"
                      completionHandler:^(id value, NSError *error) { state = [value isKindOfClass:NSString.class] ? value : @"(unavailable)"; }];
            NSDate *wait = [NSDate dateWithTimeIntervalSinceNow:3];
            while (!state && wait.timeIntervalSinceNow > 0) spin();
            fprintf(stderr, "%s; page state: %s\n", started ? "The page script timed out" : "The page never became ready",
                    (state ?: @"(no answer)").UTF8String);
            return 1;
        }

        if (argc > 4) {
            __block BOOL saved = NO;
            [webView takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
                if (image) {
                    NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation];
                    [[rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}] writeToFile:@(argv[4]) atomically:YES];
                }
                saved = YES;
            }];
            while (!saved) spin();
        }

        NSData *json = [NSJSONSerialization dataWithJSONObject:(payload ?: [NSNull null])
                                                       options:NSJSONWritingFragmentsAllowed
                                                         error:nil];
        fwrite(json.bytes, 1, json.length, stdout);
        [window orderOut:nil];
    }
    return 0;
}
