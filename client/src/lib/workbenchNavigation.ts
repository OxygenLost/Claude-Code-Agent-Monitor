/**
 * @file Navigation shared by the dedicated OpenMaus shell and command palette.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
import { Radio, Columns3, FolderOpen, Activity, ListChecks, Settings } from "lucide-react";

export const WORKBENCH_NAV = [
  { to: "/workbench", icon: Radio, key: "nav:workbench" },
  { to: "/kanban", icon: Columns3, key: "nav:agentBoard" },
  { to: "/sessions", icon: FolderOpen, key: "nav:sessions" },
  { to: "/activity", icon: Activity, key: "nav:activityFeed" },
  { to: "/issues", icon: ListChecks, key: "workbench:issues.title" },
  { to: "/settings", icon: Settings, key: "nav:workbenchConnection" },
] as const;

export function isWorkbenchDeployment(): boolean {
  return (
    typeof document !== "undefined" &&
    document.querySelector('meta[name="ccam-mode"]')?.getAttribute("content") === "workbench"
  );
}
