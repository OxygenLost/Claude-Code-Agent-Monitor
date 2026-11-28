/**
 * @file Ensures the dedicated OpenMaus shell exposes only working routes and real data.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { WorkbenchRoutes } from "../../App";
import { isWorkbenchDeployment } from "../../lib/workbenchNavigation";
import fixture from "./fixtures/workbench.json";

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  threadEvents: vi.fn(),
  event: vi.fn(),
  issue: vi.fn(),
  native: vi.fn(),
}));
vi.mock("../../lib/api", () => ({
  api: {
    workbench: {
      overview: mocks.overview,
      threadEvents: mocks.threadEvents,
      event: mocks.event,
      issue: mocks.issue,
    },
    settings: { info: mocks.native },
    sessions: { list: mocks.native, facets: mocks.native },
    agents: { list: mocks.native },
    updates: { status: mocks.native },
  },
}));
vi.mock("../../components/SplashScreen", () => ({
  SplashScreen: () => <div data-testid="native-onboarding" />,
}));

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.removeItem("kanban-board-view");
  localStorage.removeItem("sidebar-collapsed");
  mocks.overview.mockResolvedValue(structuredClone(fixture.overview));
  mocks.threadEvents.mockResolvedValue(structuredClone(fixture.threadPage));
  mocks.event.mockResolvedValue(structuredClone(fixture.event));
  mocks.issue.mockResolvedValue(structuredClone(fixture.detail));
});

function mount(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <WorkbenchRoutes />
    </MemoryRouter>
  );
}

describe("OpenMaus dedicated deployment", () => {
  it("reads deployment mode from the server shell rather than the source connection", () => {
    expect(isWorkbenchDeployment()).toBe(false);
    const meta = document.createElement("meta");
    meta.name = "ccam-mode";
    meta.content = "workbench";
    document.head.append(meta);
    try {
      expect(isWorkbenchDeployment()).toBe(true);
    } finally {
      meta.remove();
    }
  });
  it("opens all six sidebar destinations without mounting native setup or APIs", async () => {
    const user = userEvent.setup();
    mount("/workbench");
    const nav = screen.getByRole("navigation");
    expect(within(nav).getAllByRole("link")).toHaveLength(6);
    expect(await screen.findByText(fixture.detail.title)).toBeInTheDocument();
    for (const [label, content] of [
      ["Kanban Board", "Course Agent"],
      ["Sessions", "Navigation course investigation"],
      ["Activity Feed", fixture.event.summary],
      ["Persistent issues", fixture.detail.title],
      ["Connection & analysis", "OpenMausBot · test fixture"],
    ] as const) {
      await user.click(within(nav).getByRole("link", { name: label }));
      expect((await screen.findAllByText(content))[0]).toBeInTheDocument();
      expect(screen.queryByTestId("native-onboarding")).not.toBeInTheDocument();
    }
    expect(mocks.native).not.toHaveBeenCalled();
  });
  it("searches actual sessions and opens their exact thread timeline", async () => {
    const user = userEvent.setup();
    mount("/sessions");
    const link = await screen.findByRole("link", { name: "Navigation course investigation" });
    expect(link).toHaveAttribute(
      "href",
      "/workbench?sourceId=fixture-openmaus&thread=thread-course&bot=course"
    );
    await user.type(screen.getByRole("searchbox"), "nonexistent");
    expect(
      screen.queryByRole("link", { name: "Navigation course investigation" })
    ).not.toBeInTheDocument();
    await user.clear(screen.getByRole("searchbox"));
    await user.click(await screen.findByRole("link", { name: "Navigation course investigation" }));
    expect(await screen.findByText(fixture.event.summary)).toBeInTheDocument();
    expect(mocks.threadEvents).toHaveBeenCalledWith("thread-course", {
      sourceId: "fixture-openmaus",
    });
  });
  it("offers only external routes and searches external sessions in the command palette", async () => {
    const user = userEvent.setup();
    mount("/workbench");
    await screen.findByText(fixture.detail.title);
    await user.keyboard("{Control>}k{/Control}");
    const palette = await screen.findByRole("dialog");
    const input = within(palette).getByRole("combobox");
    expect(within(palette).queryByText("Agent Config")).not.toBeInTheDocument();
    expect(within(palette).queryByText("Run Agent")).not.toBeInTheDocument();
    await user.type(input, "Navigation course");
    expect(await within(palette).findByText("Navigation course investigation")).toBeInTheDocument();
    expect(mocks.native).not.toHaveBeenCalled();
  });
  it("keeps unconfigured external deployments out of the native hook setup", async () => {
    mocks.overview.mockResolvedValue({
      ...fixture.overview,
      source: null,
      sources: [],
      bots: [],
      threads: [],
    });
    mount("/kanban");
    expect(await screen.findByText(/no source/i)).toBeInTheDocument();
    expect(screen.queryByTestId("native-onboarding")).not.toBeInTheDocument();
    expect(mocks.native).not.toHaveBeenCalled();
  });
  it("redirects retired native-only deep links to the working overview", async () => {
    mount("/cc-config");
    expect(await screen.findByText(fixture.detail.title)).toBeInTheDocument();
    expect(screen.queryByTestId("native-onboarding")).not.toBeInTheDocument();
    expect(mocks.native).not.toHaveBeenCalled();
  });
});
