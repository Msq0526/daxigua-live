import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { initTheme } from "./lib/theme";
import { installChunkReloadGuard } from "./lib/chunk-reload";
import { bootstrapVersion, installVersionWatcher } from "./lib/version-watch";
import "./index.css";

initTheme();
installChunkReloadGuard();
installVersionWatcher(bootstrapVersion());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
);
