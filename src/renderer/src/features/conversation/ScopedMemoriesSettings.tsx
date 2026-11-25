import type {
  MemoryEntry,
  ScopedAgentMemory,
  ScopedMemoryProject,
  ScopedMemoryState,
  ScopedMemoryTarget,
} from "@openbot/contracts/ipc";
import { Button, ConfirmDialog, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@openbot/ui";
import { AgentMemoriesView } from "@openbot/ui/features/conversation/AgentMemoriesView";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { MemoriesPort, ScopedMemoriesPort } from "./memories-port";

const SCOPE_LABELS = {
  agent: "memory.scope.private",
  user: "memory.scope.user",
  project: "memory.scope.project",
} as const;
const SCOPES = ["agent", "user", "project"] as const;
export type MemoryScope = (typeof SCOPES)[number];
type ScopedMemoryRow = ScopedAgentMemory & MemoryEntry;

export function MemoryScopeNavigation(props: { scope: MemoryScope; onChange: (scope: MemoryScope) => void }) {
  const { t } = useText();
  return (
    <fieldset class="agent-memories-scopes" aria-label={t("memory.scope.label")}>
      <For each={SCOPES}>
        {(scope) => (
          <Button
            size="sm"
            variant={props.scope === scope ? "secondary" : "ghost"}
            aria-pressed={props.scope === scope ? "true" : "false"}
            onClick={() => props.onChange(scope)}
          >
            {t(SCOPE_LABELS[scope])}
          </Button>
        )}
      </For>
    </fieldset>
  );
}

export function ScopedMemoriesSettings(props: {
  api: ScopedMemoriesPort;
  port: MemoriesPort;
  scope: ScopedMemoryTarget["scope"];
  onScopeChange: (scope: MemoryScope) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t, errorMessage } = useText();
  const [state, setState] = createSignal<ScopedMemoryState>();
  const [projectId, setProjectId] = createSignal<string | null>(null);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [saveError, setSaveError] = createSignal<string | null>(null);
  const [savingId, setSavingId] = createSignal<string | null>(null);
  const [deleteTarget, setDeleteTarget] = createSignal<ScopedAgentMemory | null>(null);
  const projects = () => state()?.projects ?? [];
  const project = () => projects().find((candidate) => candidate.id === projectId()) ?? projects()[0];
  const target = createMemo<ScopedMemoryTarget | null>(() => {
    if (props.scope === "user") return { scope: "user" };
    const selected = project();
    return selected ? { scope: "project", projectId: selected.id } : null;
  });
  const rows = createMemo<ScopedMemoryRow[]>(() => {
    const scope = target();
    return (state()?.memories ?? [])
      .filter((memory) => memory.scope === scope?.scope && memory.projectId === scope?.projectId)
      .map((memory) => ({
        ...memory,
        origin: "manual",
        sourceTurnId: null,
        createdAt: memory.updatedAt,
      }));
  });

  let request = 0;
  async function reload(api: ScopedMemoriesPort): Promise<void> {
    const current = ++request;
    try {
      const next = await api.read();
      if (request !== current) return;
      setState(next);
      setLoadError(null);
    } catch (error) {
      if (request === current) setLoadError(errorMessage(error, t("memory.loadFailed")));
    }
  }

  createEffect(
    () => ({ api: props.api, port: props.port }),
    ({ api, port }) => {
      void reload(api);
      const stop = port.subscribe(() => void reload(api));
      return () => {
        ++request;
        stop();
      };
    },
  );

  async function save(id: string, operation: () => Promise<unknown>, fallback: string): Promise<boolean> {
    if (savingId()) return false;
    const api = props.api;
    setSavingId(id);
    setSaveError(null);
    try {
      await operation();
      await reload(api);
      return true;
    } catch (error) {
      await reload(api);
      setSaveError(errorMessage(error, fallback));
      return false;
    } finally {
      setSavingId(null);
    }
  }

  const listHeader = () => (
    <>
      <MemoryScopeNavigation
        scope={props.scope}
        onChange={(scope) => {
          if (savingId()) return;
          setSaveError(null);
          props.onScopeChange(scope);
        }}
      />
      <p class="agent-memory-state">
        {t(props.scope === "user" ? "memory.scope.userHelp" : "memory.scope.projectHelp")}
      </p>
      <Show when={props.scope === "project" && projects().length > 0}>
        <Select<ScopedMemoryProject>
          options={projects()}
          optionValue="id"
          optionTextValue="name"
          value={project() ?? null}
          disabled={savingId() !== null}
          onChange={(next) => {
            setSaveError(null);
            setProjectId(next?.id ?? null);
          }}
          itemComponent={(item) => <SelectItem item={item.item}>{item.item.rawValue.name}</SelectItem>}
        >
          <SelectTrigger aria-label={t("memory.scope.folder")}>
            <SelectValue<ScopedMemoryProject>>{(selection) => selection.selectedOption()?.name}</SelectValue>
          </SelectTrigger>
          <SelectContent />
        </Select>
      </Show>
      <Show when={loadError()}>
        <Button size="sm" variant="secondary" onClick={() => void reload(props.api)}>
          {t("common.retry")}
        </Button>
      </Show>
    </>
  );

  return (
    <>
      <Show when={props.scope === "user" ? "user" : `project-${project()?.id ?? ""}`} keyed>
        {(_target) => (
          <AgentMemoriesView
            ownerNoun="agent"
            ownerLabel={props.port.ownerLabel}
            memories={rows()}
            listHeader={listHeader()}
            emptyLabel={t(target() ? "memory.scope.empty" : "memory.scope.noProjects")}
            detailLabel={t("memory.scope.owner")}
            createDisabled={!target() || !state() || loadError() !== null}
            isReadOnly={(memory) => !memory.writable}
            loading={!state() && !loadError()}
            error={loadError() ?? (deleteTarget() ? null : saveError())}
            reachedLimit={null}
            savingId={savingId()}
            onBack={props.onBack}
            onClose={props.onClose}
            onCreate={(text) => {
              const destination = target();
              return destination
                ? save("new", () => props.api.create(destination, text), t("memory.saveFailed"))
                : Promise.resolve(false);
            }}
            onUpdate={(memory, text) => save(memory.id, () => props.api.update(memory, text), t("memory.updateFailed"))}
            onDelete={(memory) => {
              setSaveError(null);
              setDeleteTarget(memory);
            }}
          />
        )}
      </Show>
      <ConfirmDialog
        open={deleteTarget() !== null}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          const memory = deleteTarget();
          if (memory && (await save(memory.id, () => props.api.remove(memory), t("memory.deleteFailed"))))
            setDeleteTarget(null);
        }}
        title={t("memory.scope.removeTitle")}
        description={t("memory.scope.removeHelp")}
        confirmLabel={t("common.delete")}
        pending={savingId() === deleteTarget()?.id}
        error={saveError()}
        initialFocus="cancel"
      />
    </>
  );
}
