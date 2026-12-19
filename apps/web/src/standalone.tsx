import { createRoot } from "react-dom/client";
import { Welcome } from "./welcome";
import "./style.css";

// No account, database or network session is created by this entry point.
createRoot(document.getElementById("root")!).render(
  <Welcome session={{ kind: "signedOut" }} invited={false} retry={() => {}} />,
);
