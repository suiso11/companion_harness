<script lang="ts">
import type { Component } from "svelte";
import ChatPage from "./ChatPage.svelte";
import { routeForPath } from "./lib/router.js";

// PR-5 route switch. The server serves this same Svelte shell for `/` and
// every feature history route (with auth + strict CSP identical), so the
// route is derived once from `location.pathname`. Chat (`/`) stays the
// default native Svelte page; feature routes mount their dedicated surface.
// Navigation uses real anchors (server routes), so a refresh on any page works.
const pathname = typeof location === "undefined" ? "/" : location.pathname;
// `/` (and any unknown path) has no feature route; unknown paths 404 server-side.
const feature = routeForPath(pathname);
// The desktop pet shell loads this page in a transparent, frameless window:
// avatar only, no navigation shell.
const pet = pathname === "/pet" || pathname === "/pet/";

type PageComponent = Component<Record<string, never>>;
type DiaryPageComponent = Component<{ day?: string | undefined }>;

// Literal import() calls let Vite code-split each route into its own chunk.
const PAGE_LOADERS: Record<string, () => Promise<{ default: PageComponent }>> =
  {
    "/pet": () => import("./PetPage.svelte"),
    "/memory": () => import("./MemoryPage.svelte"),
    "/tasks": () => import("./AutonomyPage.svelte"),
    "/notifications": () => import("./NotificationsPage.svelte"),
    "/learning": () => import("./LearningPage.svelte"),
    "/proposals": () => import("./ProposalsPage.svelte"),
    "/trials": () => import("./TrialsPage.svelte"),
    "/shadow": () => import("./ShadowPage.svelte"),
    "/handoff": () => import("./HandoffPage.svelte"),
    "/monitor": () => import("./MonitorPage.svelte"),
    "/character": () => import("./CharacterPage.svelte"),
    "/chats": () => import("./ChatsPage.svelte"),
    "/personas": () => import("./PersonasPage.svelte"),
    "/settings": () => import("./SettingsPage.svelte"),
  };

const loadDiaryPage = (): Promise<{ default: DiaryPageComponent }> =>
  import("./DiaryPage.svelte");

const loadPage = pet
  ? PAGE_LOADERS["/pet"]
  : feature === null || feature.path === "/diary"
    ? undefined
    : PAGE_LOADERS[feature.path];
</script>

{#if feature === null && !pet}
  <ChatPage />
{:else if feature !== null && feature.path === "/diary"}
  {#await loadDiaryPage() then { default: Page }}
    <Page day={feature.day} />
  {:catch}
    <p>ページを読み込めませんでした</p>
  {/await}
{:else if loadPage !== undefined}
  {#await loadPage() then { default: Page }}
    <Page />
  {:catch}
    <p>ページを読み込めませんでした</p>
  {/await}
{/if}
