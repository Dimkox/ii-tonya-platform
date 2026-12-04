import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import {
  isYooKassaWebhookPeer,
  yookassaWebhookRoutes,
} from "./yookassa-webhook.js";
import type { YooKassaWebhookDependencies } from "./yookassa-webhook.js";

const notification = {
  type: "notification",
  event: "payment.succeeded",
  object: { id: "2f4b6d0d-000f-5000-9000-000000000601", ignored: true },
};

const build = async (
  peer = "185.71.76.4",
  focusGroupPayment?: YooKassaWebhookDependencies["focusGroupPayment"],
) => {
  const dependencies = {
    ...(focusGroupPayment ? { focusGroupPayment } : {}),
    effectivePeerAddress: vi.fn(() => peer),
    inbox: {
      claim: vi.fn<YooKassaWebhookDependencies["inbox"]["claim"]>(async () => ({
        kind: "claimed",
        claimId: "claim-1",
      })),
      complete: vi.fn(async () => undefined),
      fail: vi.fn(async () => undefined),
    },
    verify: vi.fn(async () => ({ verified: true }) as never),
    deliver: vi.fn(async () => undefined),
    resolveSucceeded: vi.fn(async () => undefined),
  };
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  await app.register(yookassaWebhookRoutes, dependencies);
  return { app, dependencies };
};

describe("YooKassa webhook boundary", () => {
  it("accepts only syntactically valid addresses from the provider IPv6 range", () => {
    expect(isYooKassaWebhookPeer("2a02:5180::1")).toBe(true);
    expect(isYooKassaWebhookPeer("2a02:5180:not-an-ip")).toBe(false);
  });

  it("accepts an allowlisted signal only after verified durable delivery", async () => {
    const { app, dependencies } = await build();
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(200);
    expect(dependencies.verify).toHaveBeenCalledOnce();
    expect(dependencies.deliver).toHaveBeenCalledOnce();
    expect(dependencies.resolveSucceeded).toHaveBeenCalledWith({
      type: notification.type,
      event: notification.event,
      object: { id: notification.object.id },
    });
    expect(dependencies.inbox.complete).toHaveBeenCalledWith("claim-1");
    expect(dependencies.deliver).toHaveBeenCalledBefore(
      dependencies.resolveSucceeded,
    );
    expect(dependencies.resolveSucceeded).toHaveBeenCalledBefore(
      dependencies.inbox.complete,
    );
    await app.close();
  });

  it("rejects spoofed forwarding from a non-provider effective peer", async () => {
    const { app, dependencies } = await build("203.0.113.10");
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      headers: { "x-forwarded-for": "185.71.76.4" },
      payload: notification,
    });
    expect(response.statusCode).toBe(403);
    expect(dependencies.verify).not.toHaveBeenCalled();
    await app.close();
  });

  it("releases a claim and returns a sanitized retryable failure", async () => {
    const { app, dependencies } = await build();
    dependencies.deliver.mockRejectedValueOnce(new Error("sensitive"));
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("sensitive");
    expect(dependencies.resolveSucceeded).not.toHaveBeenCalled();
    expect(dependencies.inbox.fail).toHaveBeenCalledWith("claim-1");
    await app.close();
  });

  it("does not deliver or resolve a terminal event mismatch", async () => {
    const { app, dependencies } = await build();
    dependencies.verify.mockRejectedValueOnce(
      new Error("yookassa_webhook_binding_mismatch"),
    );
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("binding_mismatch");
    expect(dependencies.deliver).not.toHaveBeenCalled();
    expect(dependencies.resolveSucceeded).not.toHaveBeenCalled();
    expect(dependencies.inbox.fail).toHaveBeenCalledWith("claim-1");
    await app.close();
  });

  it("keeps the response retryable when claim release ownership was lost", async () => {
    const { app, dependencies } = await build();
    dependencies.deliver.mockRejectedValueOnce(new Error("sensitive"));
    dependencies.inbox.fail.mockRejectedValueOnce(new Error("stale claim"));
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("stale claim");
    await app.close();
  });

  it("retries idempotent delivery after stale inbox completion follows resolution", async () => {
    const { app, dependencies } = await build();
    dependencies.inbox.complete
      .mockRejectedValueOnce(new Error("stale claim"))
      .mockResolvedValueOnce(undefined);
    dependencies.inbox.claim
      .mockResolvedValueOnce({ kind: "claimed", claimId: "claim-1" })
      .mockResolvedValueOnce({ kind: "claimed", claimId: "claim-2" });

    const first = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    const retry = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });

    expect(first.statusCode).toBe(503);
    expect(retry.statusCode).toBe(200);
    expect(dependencies.verify).toHaveBeenCalledTimes(2);
    expect(dependencies.deliver).toHaveBeenCalledTimes(2);
    expect(dependencies.resolveSucceeded).toHaveBeenCalledTimes(2);
    expect(dependencies.inbox.complete).toHaveBeenLastCalledWith("claim-2");
    await app.close();
  });

  it("returns retryable status while another claim owner is processing", async () => {
    const { app, dependencies } = await build();
    dependencies.inbox.claim.mockResolvedValueOnce({ kind: "busy" });
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(503);
    expect(dependencies.verify).not.toHaveBeenCalled();
    await app.close();
  });

  it("acknowledges a completed duplicate without verification", async () => {
    const { app, dependencies } = await build();
    dependencies.inbox.claim.mockResolvedValueOnce({ kind: "duplicate" });
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: notification,
    });
    expect(response.statusCode).toBe(200);
    expect(dependencies.verify).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("capture-wait ingress", () => {
  it("acknowledges verified holds and completed replays without delivery or success resolution", async () => {
    const { app, dependencies } = await build();
    dependencies.verify.mockResolvedValue(null as never);
    dependencies.inbox.claim
      .mockResolvedValueOnce({ kind: "claimed", claimId: "claim-1" })
      .mockResolvedValueOnce({ kind: "duplicate" });
    const payload = {
      ...notification,
      event: "payment.waiting_for_capture",
      object: { ...notification.object, status: "succeeded", paid: true },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/webhooks/yookassa",
        payload,
      });
      expect(response.statusCode).toBe(200);
    }
    expect(dependencies.verify).toHaveBeenCalledExactlyOnceWith({
      type: "notification",
      event: "payment.waiting_for_capture",
      object: { id: notification.object.id },
    });
    expect(dependencies.deliver).not.toHaveBeenCalled();
    expect(dependencies.resolveSucceeded).not.toHaveBeenCalled();
    expect(dependencies.inbox.complete).toHaveBeenCalledOnce();
    await app.close();
  });
  it("keeps unverifiable hold notifications retryable without financial effects", async () => {
    const { app, dependencies } = await build();
    dependencies.verify.mockRejectedValueOnce(
      new Error("private provider failure"),
    );
    const response = await app.inject({
      method: "POST",
      url: "/v1/webhooks/yookassa",
      payload: { ...notification, event: "payment.waiting_for_capture" },
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("private provider failure");
    expect(dependencies.deliver).not.toHaveBeenCalled();
    expect(dependencies.resolveSucceeded).not.toHaveBeenCalled();
    expect(dependencies.inbox.complete).not.toHaveBeenCalled();
    expect(dependencies.inbox.fail).toHaveBeenCalledWith("claim-1");
    await app.close();
  });
});

it.each(["complete", "pending", "absent"] as const)(
  "routes a focus group payment result of %s",
  async (result) => {
    const { app, dependencies } = await build(undefined, {
      handle: async () => result,
    });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/webhooks/yookassa",
        payload: notification,
      });
      expect(response.statusCode).toBe(result === "pending" ? 503 : 200);
      expect(dependencies.verify).toHaveBeenCalledTimes(
        result === "absent" ? 1 : 0,
      );
      expect(dependencies.inbox.complete).toHaveBeenCalledTimes(
        result === "pending" ? 0 : 1,
      );
    } finally {
      await app.close();
    }
  },
);
