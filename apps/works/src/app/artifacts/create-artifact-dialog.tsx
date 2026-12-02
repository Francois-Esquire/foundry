import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useId,
  useState,
} from "react";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Dialog } from "~/app/components/dialog";
import { Input } from "~/app/components/input";
import { ARTIFACT_KINDS } from "~/shared/artifacts";

export function CreateArtifactDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [mime, setMime] = useState<string>(
    ARTIFACT_KINDS[0]?.mime ?? "text/markdown"
  );
  const [description, setDescription] = useState("");
  const [text, setText] = useState("");
  const nameId = useId();
  const typeId = useId();
  const descriptionId = useId();
  const textId = useId();

  const create = useMutation({
    ...worksApi().artifacts.create.mutationOptions(),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({
        queryKey: worksApi().artifacts.list.key(),
      });
      onCreated(created.id);
    },
  });

  const handleName = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
    []
  );
  const handleMime = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => setMime(event.target.value),
    []
  );
  const handleDescription = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      setDescription(event.target.value),
    []
  );
  const handleText = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => setText(event.target.value),
    []
  );

  const submit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const trimmed = name.trim();
      if (!trimmed || create.isPending) {
        return;
      }
      create.mutate({
        ...(description.trim().length > 0
          ? { description: description.trim() }
          : {}),
        mime,
        name: trimmed,
        ...(text.length > 0 ? { text } : {}),
      });
    },
    [create, description, mime, name, text]
  );

  return (
    <Dialog
      description="Create a managed Artifact stored in Works."
      onClose={onClose}
      title="New artifact"
    >
      <form className="mt-5 space-y-4" onSubmit={submit}>
        <div className="space-y-1.5">
          <label className="block font-medium text-xs" htmlFor={nameId}>
            Name
          </label>
          <Input
            autoFocus
            disabled={create.isPending}
            id={nameId}
            onChange={handleName}
            placeholder="Quarterly plan"
            required
            value={name}
          />
        </div>

        <div className="space-y-1.5">
          <label className="block font-medium text-xs" htmlFor={typeId}>
            Type
          </label>
          <select
            className="h-9 w-full rounded-lg border border-input bg-background px-3 text-foreground text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-50"
            disabled={create.isPending}
            id={typeId}
            onChange={handleMime}
            value={mime}
          >
            {ARTIFACT_KINDS.map((preset) => (
              <option key={preset.mime} value={preset.mime}>
                {preset.label} ({preset.mime})
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5">
          <label className="block font-medium text-xs" htmlFor={descriptionId}>
            Description
          </label>
          <Input
            disabled={create.isPending}
            id={descriptionId}
            onChange={handleDescription}
            placeholder="Optional short summary"
            value={description}
          />
        </div>

        <div className="space-y-1.5">
          <label className="block font-medium text-xs" htmlFor={textId}>
            Initial content (optional)
          </label>
          <textarea
            className="min-h-24 w-full rounded-lg border border-input bg-transparent px-3 py-2 font-mono text-foreground text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30 disabled:opacity-50 dark:bg-input/30"
            disabled={create.isPending}
            id={textId}
            onChange={handleText}
            placeholder="Leave blank to start empty"
            value={text}
          />
        </div>

        {create.error && (
          <p className="text-destructive text-xs" role="alert">
            {create.error.message}
          </p>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button
            disabled={create.isPending}
            onClick={onClose}
            type="button"
            variant="ghost"
          >
            Cancel
          </Button>
          <Button
            disabled={create.isPending || name.trim().length === 0}
            type="submit"
          >
            {create.isPending ? "Creating…" : "Create artifact"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
