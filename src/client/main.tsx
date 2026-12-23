import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "vui/styles.css";
import "./app.css";
import { ToastProvider, TooltipProvider } from "vui";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TooltipProvider delay={200}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </TooltipProvider>
  </StrictMode>,
);
