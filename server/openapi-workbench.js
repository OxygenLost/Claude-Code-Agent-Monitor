/**
 * @file Documents the workbench monitor, persistent issue and review HTTP API.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: "string" };
const nullableString = { type: "string", nullable: true };
const sourceQuery = {
  name: "sourceId",
  in: "query",
  schema: string,
  description: "Configured source ID; the first source is used when omitted.",
};
const idPath = { name: "id", in: "path", required: true, schema: string };
const response = (schema, description = "Success") => ({
  description,
  content: { "application/json": { schema } },
});
const body = (schema) => ({ required: true, content: { "application/json": { schema } } });
const endpoint = (summary, schema, extra = {}) => ({
  tags: ["Workbench"],
  summary,
  responses: {
    200: response(schema),
    400: response({ type: "object" }, "Invalid input"),
    404: response({ type: "object" }, "Record not found"),
  },
  ...extra,
});
const event = {
  type: "object",
  required: ["id", "sourceId", "eventId", "type", "at", "coverage", "truncated"],
  properties: {
    id: { type: "integer" },
    sourceId: string,
    eventId: string,
    botId: nullableString,
    threadId: nullableString,
    turnId: nullableString,
    itemId: nullableString,
    provider: nullableString,
    type: string,
    at: { type: "string", format: "date-time" },
    summary: string,
    input: { nullable: true },
    output: { nullable: true },
    raw: { nullable: true },
    ok: { type: "boolean", nullable: true },
    truncated: { type: "boolean" },
    coverage: string,
    project: nullableString,
    environment: nullableString,
  },
};
const issueInput = {
  type: "object",
  required: ["sourceId", "title"],
  properties: {
    sourceId: string,
    project: string,
    environment: string,
    title: { type: "string", maxLength: 240 },
    impact: string,
    hypotheses: { type: "array", items: string },
    nextAction: string,
    eventIds: { type: "array", items: { type: "integer" } },
  },
};
const issue = {
  type: "object",
  properties: {
    ...issueInput.properties,
    id: string,
    status: { type: "string", enum: ["open", "investigating", "validating", "resolved"] },
    firstSeen: string,
    lastEvidenceAt: nullableString,
    lastReviewedAt: nullableString,
    updatedAt: string,
    resolvedAt: nullableString,
    resolution: nullableString,
    version: { type: "integer" },
    evidenceCount: { type: "integer" },
    evidence: {
      type: "array",
      items: {
        type: "object",
        properties: {
          eventId: { type: "integer" },
          note: string,
          origin: string,
          event: ref("WorkbenchEvent"),
        },
      },
    },
    history: { type: "array", items: { type: "object" } },
  },
};
const review = {
  type: "object",
  properties: {
    sourceId: string,
    configured: { type: "boolean" },
    model: nullableString,
    missingConfig: { type: "array", items: string },
    running: { type: "boolean" },
    status: {
      type: "string",
      enum: [
        "idle",
        "busy",
        "running",
        "completed",
        "no_new_events",
        "unconfigured",
        "failed",
        "interrupted",
      ],
    },
    watermark: { type: "integer" },
    lastReviewedAt: nullableString,
    lastAttemptAt: nullableString,
    summary: string,
    pendingMore: { type: "boolean" },
    ruleSignals: { type: "array", items: { type: "object" } },
    updatedIssueIds: { type: "array", items: string },
    error: { type: "object", nullable: true },
  },
};

module.exports = {
  tags: [
    {
      name: "Workbench",
      description:
        "Read-only external-agent observations and an independent, evidence-backed issue lifecycle.",
    },
  ],
  schemas: {
    WorkbenchEvent: event,
    WorkbenchIssue: issue,
    WorkbenchIssueInput: issueInput,
    WorkbenchReview: review,
  },
  paths: {
    "/api/workbench/overview": {
      get: endpoint(
        "Source health, bots, threads, open issues and recent work events",
        { type: "object" },
        { parameters: [sourceQuery] }
      ),
    },
    "/api/workbench/threads/{id}/events": {
      get: endpoint(
        "Page retained thread events in descending collection order",
        {
          type: "object",
          properties: {
            items: { type: "array", items: ref("WorkbenchEvent") },
            nextCursor: nullableString,
          },
        },
        {
          parameters: [
            idPath,
            sourceQuery,
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", default: 100, minimum: 1, maximum: 500 },
            },
            { name: "cursor", in: "query", schema: string },
            {
              name: "view",
              in: "query",
              schema: { type: "string", enum: ["work"] },
              description:
                "Omit streaming fragments and bookkeeping; omit this parameter to read the full archive.",
            },
          ],
        }
      ),
    },
    "/api/workbench/events/{id}": {
      get: endpoint(
        "Retrieve an immutable evidence event by its local integer ID",
        ref("WorkbenchEvent"),
        { parameters: [idPath] }
      ),
    },
    "/api/workbench/issues": {
      get: endpoint(
        "List persistent issues for a source",
        {
          type: "object",
          properties: {
            items: { type: "array", items: ref("WorkbenchIssue") },
            total: { type: "integer" },
          },
        },
        { parameters: [sourceQuery] }
      ),
      post: endpoint(
        "Create a scoped issue with optional event references",
        ref("WorkbenchIssue"),
        {
          requestBody: body(ref("WorkbenchIssueInput")),
          responses: {
            201: response(ref("WorkbenchIssue")),
            400: response({ type: "object" }, "Invalid fields or evidence scope"),
          },
        }
      ),
    },
    "/api/workbench/issues/{id}": {
      get: endpoint(
        "Read an issue with evidence snapshots and change history",
        ref("WorkbenchIssue"),
        { parameters: [idPath] }
      ),
      patch: endpoint(
        "Update an issue; resolution requires a verification note",
        ref("WorkbenchIssue"),
        {
          parameters: [idPath],
          requestBody: body({
            type: "object",
            properties: {
              ...issueInput.properties,
              status: issue.properties.status,
              resolution: string,
              note: string,
              version: {
                type: "integer",
                description: "Expected current version; conflicts return 409.",
              },
            },
          }),
        }
      ),
    },
    "/api/workbench/issues/{id}/evidence": {
      post: endpoint(
        "Link a real event from the same source, project and environment",
        ref("WorkbenchIssue"),
        {
          parameters: [idPath],
          requestBody: body({
            type: "object",
            required: ["eventId"],
            properties: { eventId: { type: "integer" }, note: string },
          }),
          responses: {
            201: response(ref("WorkbenchIssue")),
            400: response({ type: "object" }, "Invalid event reference"),
          },
        }
      ),
    },
    "/api/workbench/review": {
      get: endpoint(
        "Inspect review configuration, progress and last result",
        ref("WorkbenchReview"),
        { parameters: [sourceQuery] }
      ),
      post: endpoint(
        "Review one bounded incremental batch; never control or resolve a bot",
        ref("WorkbenchReview"),
        {
          requestBody: body({
            type: "object",
            required: ["sourceId"],
            properties: { sourceId: string },
          }),
        }
      ),
    },
  },
};
