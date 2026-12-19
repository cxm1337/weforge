import mark from "./art/mark.png";

export function Brand() {
  return (
    <a
      href={import.meta.env.MODE === "standalone" ? "#top" : "/"}
      className="brand"
      aria-label="WeForge 首页"
    >
      <img src={mark} width="32" height="32" alt="" />
      WeForge
    </a>
  );
}
