import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/global.css";
import { App } from "./app/App";

// Windows draws its window buttons over the page, which keeps a strip for them (styles/tokens.css, WIN-245).
if (window.agent?.platform) document.documentElement.dataset.platform = window.agent.platform;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
