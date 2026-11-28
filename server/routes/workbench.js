/**
 * @file Exposes the external-agent monitor and evidence-backed issue ledger.
 * Mutations affect only this dashboard's records; no route controls a source bot.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { Router } = require("express");

function createWorkbenchRouter(service) {
  const router = Router();
  const { eventStore, issueStore } = service;

  function sourceId(value) {
    const id = value || eventStore.listSources()[0]?.id;
    if (typeof id !== "string" || !eventStore.getSource(id)) {
      const error = new Error("Select a configured workbench source");
      error.status = 400;
      error.code = "SOURCE_REQUIRED";
      throw error;
    }
    return id;
  }
  function body(req) {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      const error = new Error("Expected a JSON object");
      error.status = 400;
      throw error;
    }
    return req.body;
  }
  function missing(kind) {
    const error = new Error(`${kind} was not found`);
    error.status = 404;
    error.code = "NOT_FOUND";
    throw error;
  }
  const handle = (fn) => (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch(next);
  };

  router.get(
    "/overview",
    handle((req, res) => {
      const id = req.query.sourceId
        ? sourceId(req.query.sourceId)
        : eventStore.listSources()[0]?.id;
      res.json(service.overview(id));
    })
  );

  router.get(
    "/threads/:id/events",
    handle((req, res) => {
      const id = sourceId(req.query.sourceId);
      if (!eventStore.getThread(id, req.params.id)) missing("Thread");
      const limit = Number(req.query.limit ?? 100);
      const cursor = req.query.cursor;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        (cursor != null && (typeof cursor !== "string" || !/^\d+$/.test(cursor)))
      ) {
        const error = new Error("limit must be 1–500 and cursor must be a nonnegative integer");
        error.status = 400;
        throw error;
      }
      res.json(
        eventStore.listEvents({
          sourceId: id,
          threadId: req.params.id,
          limit,
          cursor,
          workOnly: req.query.view === "work",
        })
      );
    })
  );
  router.get(
    "/events/:id",
    handle((req, res) => {
      const id = Number(req.params.id);
      const event = Number.isSafeInteger(id) && id > 0 ? eventStore.getEvent(id) : null;
      res.json(event || missing("Event"));
    })
  );
  router.get(
    "/issues",
    handle((req, res) => {
      const id = sourceId(req.query.sourceId);
      res.json(issueStore.list({ sourceId: id }));
    })
  );
  router.get(
    "/issues/:id",
    handle((req, res) => {
      res.json(issueStore.get(req.params.id) || missing("Issue"));
    })
  );
  router.post(
    "/issues",
    handle((req, res) => {
      const input = body(req);
      const issue = issueStore.create({ ...input, sourceId: sourceId(input.sourceId) });
      res.status(201).json(issue);
    })
  );
  router.patch(
    "/issues/:id",
    handle((req, res) => {
      const input = body(req);
      if (!issueStore.get(req.params.id)) missing("Issue");
      const { version, ...patch } = input;
      res.json(
        issueStore.update(req.params.id, {
          ...patch,
          ...(version === undefined ? {} : { expectedVersion: version }),
        })
      );
    })
  );
  router.post(
    "/issues/:id/evidence",
    handle((req, res) => {
      const input = body(req);
      if (!issueStore.get(req.params.id)) missing("Issue");
      issueStore.addEvidence(req.params.id, input);
      res.status(201).json(issueStore.get(req.params.id));
    })
  );
  router.get(
    "/review",
    handle((req, res) => {
      res.json(service.reviewStatus(sourceId(req.query.sourceId)));
    })
  );
  router.post(
    "/review",
    handle(async (req, res) => {
      const id = sourceId(body(req).sourceId);
      res.json(await service.review({ sourceId: id }));
    })
  );

  router.use((error, _req, res, _next) => {
    const status = error.status || error.statusCode || (error.code === "CONFLICT" ? 409 : 500);
    const expected = status >= 400 && status < 500;
    if (!expected) console.warn("[workbench] request failed:", error.code || error.name);
    res.status(status).json({
      error: {
        code: expected ? error.code || "INVALID_REQUEST" : "WORKBENCH_ERROR",
        message: expected ? error.message : "Workbench request failed",
      },
    });
  });
  return router;
}

module.exports = { createWorkbenchRouter };
