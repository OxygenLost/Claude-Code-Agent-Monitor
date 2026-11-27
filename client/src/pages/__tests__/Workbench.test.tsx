/**
 * @file Workbench.test.tsx
 * @description Exercises source visibility, evidence linking, explicit issue
 * resolution and review degradation through the workbench's real UI controls.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { Workbench } from "../Workbench";
import fixtureJson from "./fixtures/workbench.json";
import type {
  WorkbenchEvent,
  WorkbenchEventPage,
  WorkbenchIssueDetail,
  WorkbenchOverview,
  WorkbenchReview,
} from "../../lib/workbench";

const workbenchApi = vi.hoisted(() => ({
  overview: vi.fn(),
  threadEvents: vi.fn(),
  event: vi.fn(),
  issues: vi.fn(),
  issue: vi.fn(),
  createIssue: vi.fn(),
  updateIssue: vi.fn(),
  addEvidence: vi.fn(),
  review: vi.fn(),
  reviewStatus: vi.fn(),
}));
vi.mock("../../lib/api", () => ({ api: { workbench: workbenchApi } }));

const fixture = fixtureJson as {
  overview: WorkbenchOverview;
  event: WorkbenchEvent;
  detail: WorkbenchIssueDetail;
  threadPage: WorkbenchEventPage;
  review: WorkbenchReview;
};

function mount(path = "/workbench") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Workbench />
    </MemoryRouter>
  );
}

async function loaded() {
  await screen.findByText("OpenMausBot · test fixture");
}

async function expandEvent(user: ReturnType<typeof userEvent.setup>) {
  const summary = screen.getByText(fixture.event.summary).closest("summary");
  expect(summary).not.toBeNull();
  await user.click(summary!);
}

beforeEach(() => {
  vi.clearAllMocks();
  workbenchApi.overview.mockResolvedValue(structuredClone(fixture.overview));
  workbenchApi.threadEvents.mockResolvedValue(structuredClone(fixture.threadPage));
  workbenchApi.event.mockResolvedValue(structuredClone(fixture.event));
  workbenchApi.issue.mockResolvedValue(structuredClone(fixture.detail));
  workbenchApi.issues.mockResolvedValue({ items: structuredClone(fixture.overview.issues) });
  workbenchApi.review.mockResolvedValue(structuredClone(fixture.review));
  workbenchApi.reviewStatus.mockResolvedValue(structuredClone(fixture.review));
  workbenchApi.createIssue.mockResolvedValue(structuredClone(fixture.detail));
  workbenchApi.updateIssue.mockResolvedValue(structuredClone(fixture.detail));
  workbenchApi.addEvidence.mockResolvedValue(structuredClone(fixture.detail));
});

describe("Workbench", () => {
  it("keeps an unresolved issue open after the agent turn has completed", async () => {
    mount();
    await loaded();
    expect(screen.getByText("Turn completed")).toBeInTheDocument();
    expect(screen.getByText(fixture.detail.title)).toBeInTheDocument();
    expect(screen.getByText("Investigating")).toBeInTheDocument();
    expect(screen.getByText("Issues remain open when a conversation ends.")).toBeInTheDocument();
    expect(workbenchApi.updateIssue).not.toHaveBeenCalled();
  });

  it("expands the actual tool input and output while retaining its truncation warning", async () => {
    const user = userEvent.setup();
    mount();
    await loaded();
    await expandEvent(user);
    expect(screen.getByText(fixture.event.output as string)).toBeVisible();
    expect(screen.getByText(/python measure_tf.py/)).toBeVisible();
    expect(screen.getAllByText("Truncated output").length).toBeGreaterThan(0);
    expect(screen.getByText("Execution succeeded")).toBeVisible();
  });

  it("opens the selected agent thread and loads older evidence by cursor", async () => {
    const user = userEvent.setup();
    mount();
    await loaded();
    await user.click(screen.getByRole("button", { name: /Course Agent/ }));
    await waitFor(() =>
      expect(workbenchApi.threadEvents).toHaveBeenCalledWith("thread-course", {
        sourceId: "fixture-openmaus",
      })
    );
    expect(await screen.findByText("Navigation course investigation")).toBeInTheDocument();
    workbenchApi.threadEvents.mockResolvedValueOnce({
      items: [{ ...fixture.event, id: 8, summary: "Earlier receipt measurement" }],
      nextCursor: null,
    });
    await user.click(await screen.findByRole("button", { name: "Load earlier events" }));
    expect(await screen.findByText("Earlier receipt measurement")).toBeInTheDocument();
    expect(workbenchApi.threadEvents).toHaveBeenLastCalledWith("thread-course", {
      sourceId: "fixture-openmaus",
      cursor: "42",
    });
    expect(screen.queryByRole("button", { name: "Load earlier events" })).not.toBeInTheDocument();
  });

  it("creates a scoped issue from a real stored event", async () => {
    const user = userEvent.setup();
    const created = {
      ...structuredClone(fixture.detail),
      id: "iss_created",
      title: "Investigate UDP buffering",
    };
    workbenchApi.createIssue.mockResolvedValue(created);
    workbenchApi.issue.mockImplementation((id) =>
      Promise.resolve(id === created.id ? created : fixture.detail)
    );
    mount();
    await loaded();
    await expandEvent(user);
    await user.click(screen.getByRole("button", { name: "Track as an issue" }));
    const form = screen.getByRole("form", { name: "New issue" });
    await user.type(within(form).getByLabelText("Issue title"), created.title);
    await user.type(
      within(form).getByLabelText("Next experiment or action"),
      "Compare transport paths."
    );
    await user.click(within(form).getByRole("button", { name: "New issue" }));
    await waitFor(() =>
      expect(workbenchApi.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: "fixture-openmaus",
          title: created.title,
          eventIds: [42],
          project: "nav_program",
          environment: "test-lab",
          nextAction: "Compare transport paths.",
        })
      )
    );
    expect(await screen.findByText("Issue created.")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: created.title })).toBeInTheDocument();
  });

  it("links the selected event to the persistent issue", async () => {
    const user = userEvent.setup();
    mount("/workbench?issue=iss_fixture");
    await loaded();
    await screen.findByRole("heading", { name: fixture.detail.title });
    await expandEvent(user);
    await user.click(screen.getByRole("button", { name: "Link to selected issue" }));
    await waitFor(() =>
      expect(workbenchApi.addEvidence).toHaveBeenCalledWith("iss_fixture", { eventId: 42 })
    );
    expect(await screen.findByText("Evidence linked.")).toBeInTheDocument();
  });

  it("requires verification before resolving and sends optimistic version control", async () => {
    const user = userEvent.setup();
    mount("/workbench?issue=iss_fixture");
    await loaded();
    await user.click(await screen.findByRole("button", { name: "Edit issue" }));
    const form = screen.getByRole("form", { name: "Edit issue" });
    await user.selectOptions(within(form).getByLabelText("Issue status"), "resolved");
    const save = within(form).getByRole("button", { name: "Save changes" });
    expect(save).toBeDisabled();
    expect(
      screen.getByText("Describe what was verified before resolving the issue.")
    ).toBeInTheDocument();
    await user.type(
      within(form).getByLabelText("Resolution and verification"),
      "Repeated the same load; TF latency remained below the threshold."
    );
    await user.click(save);
    await waitFor(() =>
      expect(workbenchApi.updateIssue).toHaveBeenCalledWith(
        "iss_fixture",
        expect.objectContaining({
          status: "resolved",
          expectedVersion: 1,
          resolution: "Repeated the same load; TF latency remained below the threshold.",
        })
      )
    );
    expect(workbenchApi.updateIssue.mock.calls[0]?.[1]).not.toHaveProperty("sourceId");
    expect(workbenchApi.updateIssue.mock.calls[0]?.[1]).not.toHaveProperty("environment");
  });

  it("shows an unconfigured reviewer without disabling monitoring", async () => {
    const user = userEvent.setup();
    mount();
    await loaded();
    await user.click(screen.getByRole("button", { name: "Review new evidence" }));
    await waitFor(() =>
      expect(workbenchApi.review).toHaveBeenCalledWith({ sourceId: "fixture-openmaus" })
    );
    expect(screen.getByText("Model not configured")).toBeInTheDocument();
    expect(screen.getByText("Review model is not configured.")).toBeInTheDocument();
    expect(screen.getByText(fixture.event.summary)).toBeInTheDocument();
  });

  it("keeps review failures and remaining history visible", async () => {
    const user = userEvent.setup();
    workbenchApi.review.mockResolvedValue({
      ...fixture.review,
      status: "failed",
      configured: true,
      pendingMore: true,
      error: { code: "provider_timeout", message: "The review provider timed out." },
    });
    mount();
    await loaded();
    await user.click(screen.getByRole("button", { name: "Review new evidence" }));
    expect(await screen.findByText("The review provider timed out.")).toBeInTheDocument();
    expect(screen.getByText("Review failed")).toBeInTheDocument();
    expect(
      screen.getByText(
        "More collected history is waiting for review. This result covers the current batch."
      )
    ).toBeInTheDocument();
    expect(screen.getByText(fixture.event.summary)).toBeInTheDocument();
  });

  it("opens a referenced historical event independently of the latest page", async () => {
    const older = {
      ...fixture.event,
      id: 7,
      summary: "Historical evidence",
      output: "Original historical measurement: 1.636 s",
    };
    workbenchApi.event.mockResolvedValue(older);
    mount("/workbench?event=7&issue=iss_fixture");
    await loaded();
    expect(await screen.findByText("Historical evidence")).toBeInTheDocument();
    expect(screen.getByText(older.output)).toBeVisible();
    expect(workbenchApi.event).toHaveBeenCalledWith(7);
    expect(screen.getByText("Referenced evidence")).toBeInTheDocument();
  });

  it("reports polling failures while retaining the last observed state", async () => {
    const user = userEvent.setup();
    mount();
    await loaded();
    workbenchApi.overview.mockRejectedValueOnce(new Error("Source endpoint is unreachable"));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(
      await screen.findByText("Refresh failed. Previously received data remains visible.")
    ).toBeInTheDocument();
    expect(screen.getByText("Source endpoint is unreachable")).toBeInTheDocument();
    expect(screen.getByText(fixture.event.summary)).toBeInTheDocument();
  });

  it("has an honest empty state before a source is configured", async () => {
    workbenchApi.overview.mockResolvedValue({
      source: null,
      sources: [],
      counts: { bots: 0, running: 0, waiting: 0, openIssues: 0 },
      bots: [],
      threads: [],
      issues: [],
      activity: [],
      review: null,
      updatedAt: fixture.overview.updatedAt,
    });
    mount();
    expect(await screen.findByText("No source connected")).toBeInTheDocument();
    expect(screen.getByText("No agents received yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New issue" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Review new evidence" })).toBeDisabled();
    expect(screen.queryByText(fixture.event.summary)).not.toBeInTheDocument();
  });
});
