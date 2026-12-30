# Egri architecture

![Egri components](assets/egri-architecture.png)

The React client uses the authenticated Fastify API for workspace state, streaming events and approvals. The native entry point is [server/native.ts](../server/native.ts). [server/main.ts](../server/main.ts) runs the standalone hub or in-memory demo.

- [Hub](../server/hub.ts) coordinates identities, conversations, assistant requests and delivery. [Store](../server/store.ts) persists workspace state in SQLite.
- [Runtime](../server/runtime/manager.ts) owns coding sessions and turns. Native adapters communicate with local CLI processes. A trusted [ACP agent](acp-plugins.md) can add another execution backend.
- The assistant can propose a coding task for the owner. Approval and execution are separate. Group consultation uses its own knowledge scope. Optional [server plugins](integrations.md) supply external data.
- A [paired device](multi-machine.md) initiates the connection. Project grants determine whether metadata, conversation content or execution is available.

The diagram is editable in [draw.io](assets/egri-architecture.drawio). Credentials, databases and local plugin implementations belong outside this checkout.
