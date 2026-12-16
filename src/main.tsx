import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import { ConnectionManager } from "./views/ConnectionManager";
import { ConnectionEditor } from "./views/ConnectionEditor";
import { MainWindow } from "./views/MainWindow";
import { TransferWizard } from "./views/TransferWizard";

// Every window loads the same bundle; ?view= picks the screen.
const params = new URLSearchParams(window.location.search);
const view = import.meta.env.VITE_DEMO_VIEW || (params.get("view") ?? "main");
if (import.meta.env.VITE_DEMO_VIEW) params.set("id", "p3");
// e.g. VITE_DEMO_TRANSFER=export:deliveries or import:deliveries:orders
if (import.meta.env.VITE_DEMO_TRANSFER) {
  const [mode, db, collection] = String(import.meta.env.VITE_DEMO_TRANSFER).split(":");
  params.set("mode", mode);
  if (db) params.set("db", db);
  if (collection) params.set("collection", collection);
}

function App() {
  switch (view) {
    case "editor":
      return <ConnectionEditor id={params.get("id")} newId={params.get("new")} />;
    case "manager":
      return <ConnectionManager />;
    case "transfer":
      return (
        <TransferWizard
          mode={params.get("mode") === "import" ? "import" : "export"}
          id={params.get("id") ?? ""}
          db={params.get("db")}
          collection={params.get("collection")}
        />
      );
    default:
      return <MainWindow />;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
