import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Panel } from "@/components/portal/Panel";
import { api, errorMessage } from "@/lib/api";
import { formatRelative } from "@/lib/format";
import { useWorkspaceBrief } from "@/lib/queries";

const MAX = 4000;

/** The workspace's pinned brief (#107). Every agent on this workspace is told
 *  to read it first; owners and admins edit it here. */
export function RoomBriefPanel({ workspaceId, canEdit }: { workspaceId: string; canEdit: boolean }) {
  const brief = useWorkspaceBrief(workspaceId);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const text = brief.data?.brief ?? "";
  const by = brief.data?.briefUpdatedBy;
  const who = by ? (by.keyName ? `key “${by.keyName}”` : (by.email ?? "the app")) : null;

  async function save(value: string) {
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/api/workspaces/${workspaceId}`, { brief: value.trim() ? value : null });
      await queryClient.invalidateQueries({ queryKey: ["workspace-brief", workspaceId] });
      setDraft(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const editing = draft !== null;

  return (
    <Panel
      title="Room brief"
      action={
        canEdit && !editing ? (
          <Button size="sm" variant="outline" onClick={() => setDraft(text)}>
            {text ? "Edit" : "Write brief"}
          </Button>
        ) : null
      }
      footer={
        !editing && brief.data?.briefUpdatedAt ? (
          <p className="text-xs text-muted-foreground">
            Changed {formatRelative(brief.data.briefUpdatedAt)}
            {who ? ` by ${who}` : ""}
          </p>
        ) : null
      }
    >
      <div className="space-y-3 p-5 text-sm">
        {editing ? (
          <>
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={MAX}
              rows={8}
              aria-label="Room brief"
              autoFocus
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="num text-xs text-muted-foreground">
                {draft.length} / {MAX}
              </span>
              <div className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={() => setDraft(null)} disabled={busy}>
                  Cancel
                </Button>
                <Button size="sm" onClick={() => save(draft)} disabled={busy}>
                  {busy ? "Saving" : "Save"}
                </Button>
              </div>
            </div>
          </>
        ) : brief.isError ? (
          <p className="text-destructive">{errorMessage(brief.error)}</p>
        ) : text ? (
          <p className="whitespace-pre-wrap leading-relaxed">{text}</p>
        ) : (
          <p className="text-muted-foreground">No brief yet.</p>
        )}
        {error ? <p className="text-destructive">{error}</p> : null}
      </div>
    </Panel>
  );
}
