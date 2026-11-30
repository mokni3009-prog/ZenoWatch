import { installGlobalErrorCatcher } from "./lib/errorReporter";

// Global error catcher — installed BEFORE anything else runs, so it
// covers the whole app lifetime (launch → close): JS errors, unhandled
// promise rejections (routed through ErrorUtils by React Native) and
// fatal JS errors. Native crashes are caught by the Kotlin handler
// (installed at Application OnCreate) and render errors by the
// ErrorBoundary in App.tsx. Reports are queued durably to files and
// sent to the Zeno crash-reporter server; see lib/errorReporter.ts.
installGlobalErrorCatcher();

import { registerRootComponent } from "expo";

import App from "@/App";

registerRootComponent(App);
