import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installChunkPreloadRecovery } from "./chunkReload";
import "./index.css";
import { registerServiceWorker } from "./pushClient";

installChunkPreloadRecovery();

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}

// Service worker for OS push notifications (no offline caching).
void registerServiceWorker();
