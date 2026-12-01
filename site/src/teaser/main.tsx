import { createRoot } from "react-dom/client";
import "../console/console.css";
import "./window.css";
import { HeroWindow, AppFrame } from "./Window";
import { BareList } from "./Bare";
import { ApprovalIsland } from "./ApprovalIsland";
import { BoundsIsland } from "./Bounds";
import { WatchIsland } from "./Watch";

const mount = (id: string, node: React.ReactNode) => {
  const el = document.getElementById(id);
  if (el) createRoot(el).render(node);
};

mount("hero-console", <HeroWindow />);
mount("app-frame", <AppFrame />);
mount("bare-list", <BareList />);
mount("approval-card", <ApprovalIsland />);
mount("bounds-card", <BoundsIsland />);
mount("watch-card", <WatchIsland />);
