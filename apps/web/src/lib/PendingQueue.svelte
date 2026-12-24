<script lang="ts">
import { fetchJson } from "./api.js";
import type { PendingMessage } from "./pending_messages.js";

let {
  sessionId,
  messages,
  onRemoved,
  onError,
}: {
  sessionId: string;
  messages: PendingMessage[];
  onRemoved: (id: string) => void;
  onError: () => void;
} = $props();

let cancellingId: string | null = $state(null);

async function cancel(id: string): Promise<void> {
  if (cancellingId !== null) return;
  cancellingId = id;
  try {
    const res = await fetchJson(
      `/api/sessions/${encodeURIComponent(sessionId)}/pending-messages/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
      },
    );
    if (res.status === 200) {
      onRemoved(id);
      return;
    }
    onError();
  } catch {
    onError();
  } finally {
    if (cancellingId === id) cancellingId = null;
  }
}
</script>

{#each messages as pending (pending.id)}
  <section
    data-pending-message="true"
    data-pending-position={pending.position}
    aria-label="待機中のメッセージ"
  >
    <div class="msg-user-row msg-pending-row">
      <span class="msg-pending-label">待機中</span>
      <p>{pending.text}</p>
      <button
        type="button"
        class="msg-pending-cancel"
        data-pending-cancel={pending.id}
        aria-label="待機中のメッセージを取り消す"
        disabled={cancellingId === pending.id}
        onclick={() => void cancel(pending.id)}
      >
        取り消す
      </button>
    </div>
  </section>
{/each}

<style>
  .msg-pending-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .msg-pending-row p {
    margin: 0;
  }

  .msg-pending-label {
    font-size: 0.75rem;
    color: var(--muted-foreground);
    border: 1px solid var(--border-subtle);
    padding: 0.05rem 0.4rem;
    white-space: nowrap;
  }

  .msg-pending-cancel {
    font-size: 0.75rem;
  }
</style>
