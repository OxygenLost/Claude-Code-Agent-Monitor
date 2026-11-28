/**
 * @file Verifies Kanban selects the configured OpenMaus source before native onboarding.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { KanbanRoute } from "../KanbanBoard";
import fixture from "./fixtures/workbench.json";
import type { WorkbenchOverview } from "../../lib/workbench";

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  agents: vi.fn(),
  sessions: vi.fn(),
}));
vi.mock("../../lib/api", () => ({
  api: {
    workbench: { overview: mocks.overview },
    agents: { list: mocks.agents },
    sessions: { list: mocks.sessions },
  },
}));
vi.mock("../../components/SplashScreen", () => ({
  SplashScreen: () => <div data-testid="native-onboarding" />,
}));

function mount(path = "/kanban?view=agents") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <KanbanRoute />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.removeItem("kanban-board-view");
  mocks.overview.mockResolvedValue(structuredClone(fixture.overview));
  mocks.agents.mockResolvedValue({ agents: [] });
  mocks.sessions.mockResolvedValue({ sessions: [] });
});

describe("Kanban source selection", () => {
  it("renders actual external agents without opening onboarding and links to their evidence", async () => {
    mount();
    const card = await screen.findByRole("link", { name: /Course Agent/ });
    expect(card).toHaveAttribute("href", "/workbench?sourceId=fixture-openmaus&bot=course");
    expect(screen.queryByTestId("native-onboarding")).not.toBeInTheDocument();
    expect(mocks.agents).not.toHaveBeenCalled();
    expect(mocks.sessions).not.toHaveBeenCalled();
    expect(within(card).getByText("Course Agent")).toBeInTheDocument();
  });

  it("switches to sessions and opens the exact source thread", async () => {
    const user = userEvent.setup();
    mount();
    await screen.findByRole("link", { name: /Course Agent/ });
    await user.click(screen.getByRole("tab", { name: "Sessions" }));
    const card = await screen.findByRole("link", { name: /Navigation course investigation/ });
    expect(card).toHaveAttribute(
      "href",
      "/workbench?sourceId=fixture-openmaus&bot=course&thread=thread-course"
    );
  });

  it("keeps native onboarding and native agent retrieval when no source is configured", async () => {
    mocks.overview.mockResolvedValue({ ...fixture.overview, source: null, sources: [] });
    mount();
    expect(await screen.findByTestId("native-onboarding")).toBeInTheDocument();
    expect(await screen.findByText("No agents tracked yet")).toBeInTheDocument();
    expect(mocks.agents).toHaveBeenCalled();
  });

  it("reports failed external discovery rather than mistakenly opening native setup", async () => {
    const user = userEvent.setup();
    mocks.overview.mockRejectedValueOnce(new Error("Connection unavailable"));
    mount();
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection unavailable");
    expect(screen.queryByTestId("native-onboarding")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /Course Agent/ })).toBeInTheDocument();
  });

  it("updates the status lanes from live source snapshots without changing execution state", async () => {
    const user = userEvent.setup();
    const next = structuredClone(fixture.overview) as WorkbenchOverview;
    next.bots[0]!.status = "running";
    mocks.overview.mockResolvedValueOnce(fixture.overview).mockResolvedValueOnce(next);
    mount();
    const card = await screen.findByRole("link", { name: /Course Agent/ });
    expect(card.closest(".flex-shrink-0")).toHaveTextContent("Turn completed");
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    const updated = await screen.findByRole("link", { name: /Course Agent/ });
    // The snapshot may resolve immediately or on the next render; assert the lane, not a CSS color.
    expect(updated.closest(".flex-shrink-0")).toHaveTextContent("Running");
  });
});
