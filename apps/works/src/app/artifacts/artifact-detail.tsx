import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  ExternalLinkIcon,
  EyeIcon,
  Trash2Icon,
} from "lucide-react";
import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";
import { worksApi } from "~/app/api/client";
import { Button } from "~/app/components/button";
import { Card } from "~/app/components/card";
import { Dialog } from "~/app/components/dialog";
import { Input } from "~/app/components/input";
import type { ArtifactDetails, ArtifactFileEntry } from "~/shared/artifacts";
import { ArtifactOpenerDialog, useArtifactOpener } from "./artifact-opener";
import { artifactKind, formatBytes } from "./artifact-type";
import { useArtifactsWatch } from "./use-artifacts-watch";

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function FilePreviewPanel({
  artifactId,
  digest,
  filePath,
  onClose,
}: {
  artifactId: string;
  digest: string;
  filePath: string;
  onClose: () => void;
}) {
  const preview = useQuery(
    worksApi().artifacts.readText.queryOptions({
      input: { digest, id: artifactId, path: filePath },
    })
  );

  return (
    <Card className="px-6" size="sm">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 className="truncate font-medium font-mono text-xs">{filePath}</h3>
          {preview.data && (
            <p className="text-muted-foreground text-xs">
              {formatBytes(preview.data.bytes)} ·{" "}
              {preview.data.digest.slice(0, 12)}
            </p>
          )}
        </div>
        <Button onClick={onClose} size="sm" variant="ghost">
          Hide preview
        </Button>
      </div>
      {preview.isLoading && (
        <p className="text-muted-foreground text-xs">Loading file content…</p>
      )}
      {preview.error && (
        <p className="text-destructive text-xs" role="alert">
          {preview.error.message}
        </p>
      )}
      {preview.data && (
        <pre className="max-h-96 overflow-auto rounded-xl border border-border/50 bg-muted/40 p-4 font-mono text-xs leading-relaxed">
          {preview.data.text.length > 0 ? preview.data.text : "(empty file)"}
        </pre>
      )}
    </Card>
  );
}

function FileRow({
  file,
  onPreview,
  selected,
}: {
  file: ArtifactFileEntry;
  onPreview: (file: ArtifactFileEntry) => void;
  selected: boolean;
}) {
  const handlePreview = useCallback(() => onPreview(file), [file, onPreview]);
  return (
    <tr className="border-border/40 border-t">
      <td className="py-2.5 pr-4 font-mono text-xs">{file.path}</td>
      <td className="py-2.5 pr-4 text-muted-foreground text-xs">
        {file.mime ?? "—"}
      </td>
      <td className="py-2.5 pr-4 text-muted-foreground text-xs">
        {formatBytes(file.bytes)}
      </td>
      <td className="py-2.5 pr-4 font-mono text-muted-foreground text-xs">
        {file.digest.slice(0, 10)}
      </td>
      <td className="py-2.5 text-right">
        <Button
          onClick={handlePreview}
          size="xs"
          variant={selected ? "secondary" : "ghost"}
        >
          <EyeIcon className="size-3.5" />
          {selected ? "Viewing" : "Preview"}
        </Button>
      </td>
    </tr>
  );
}

function MetadataEditor({
  artifact,
  onSaved,
}: {
  artifact: ArtifactDetails;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(artifact.name);
  const [description, setDescription] = useState(artifact.description ?? "");
  const baselineRef = useRef({
    description: artifact.description ?? "",
    id: artifact.id,
    name: artifact.name,
  });
  const nameId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const previous = baselineRef.current;
    const sameArtifact = previous.id === artifact.id;
    const nextDescription = artifact.description ?? "";
    if (!sameArtifact) {
      setName(artifact.name);
      setDescription(nextDescription);
      baselineRef.current = {
        description: nextDescription,
        id: artifact.id,
        name: artifact.name,
      };
      return;
    }
    setName((current) => (current === previous.name ? artifact.name : current));
    setDescription((current) =>
      current === previous.description ? nextDescription : current
    );
    baselineRef.current = {
      description: nextDescription,
      id: artifact.id,
      name: artifact.name,
    };
  }, [artifact.description, artifact.id, artifact.name]);

  const update = useMutation({
    ...worksApi().artifacts.update.mutationOptions(),
    onSuccess: async (saved) => {
      const savedDescription = saved.description ?? "";
      setName(saved.name);
      setDescription(savedDescription);
      baselineRef.current = {
        description: savedDescription,
        id: saved.id,
        name: saved.name,
      };
      await onSaved();
    },
  });

  const handleName = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => setName(event.target.value),
    []
  );
  const handleDescription = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      setDescription(event.target.value),
    []
  );

  const dirty =
    name.trim() !== artifact.name ||
    description.trim() !== (artifact.description ?? "");

  const submit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      if (!dirty || name.trim().length === 0 || update.isPending) {
        return;
      }
      update.mutate({
        description:
          description.trim().length === 0 ? null : description.trim(),
        id: artifact.id,
        name: name.trim(),
      });
    },
    [artifact.id, description, dirty, name, update]
  );

  return (
    <Card className="px-6" size="sm">
      <h2 className="font-medium text-sm">Details</h2>
      <form className="space-y-4" onSubmit={submit}>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="block font-medium text-xs" htmlFor={nameId}>
              Name
            </label>
            <Input
              disabled={update.isPending}
              id={nameId}
              onChange={handleName}
              required
              value={name}
            />
          </div>
          <div className="space-y-1.5">
            <label
              className="block font-medium text-xs"
              htmlFor={descriptionId}
            >
              Description
            </label>
            <Input
              disabled={update.isPending}
              id={descriptionId}
              onChange={handleDescription}
              placeholder="Add a short description"
              value={description}
            />
          </div>
        </div>
        {update.error && (
          <p className="text-destructive text-xs" role="alert">
            {update.error.message}
          </p>
        )}
        <div className="flex justify-end">
          <Button
            disabled={!dirty || name.trim().length === 0 || update.isPending}
            size="sm"
            type="submit"
          >
            {update.isPending ? "Saving…" : "Save details"}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function ArtifactDetail({ artifactId }: { artifactId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const opener = useArtifactOpener();

  useArtifactsWatch(artifactId);

  const details = useQuery(
    worksApi().artifacts.get.queryOptions({ input: { id: artifactId } })
  );

  const invalidate = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: worksApi().artifacts.list.key(),
      }),
      queryClient.invalidateQueries({
        queryKey: worksApi().artifacts.get.queryKey({
          input: { id: artifactId },
        }),
      }),
    ]);
  }, [artifactId, queryClient]);

  const archive = useMutation({
    ...worksApi().artifacts.archive.mutationOptions(),
    onSuccess: invalidate,
  });

  const unarchive = useMutation({
    ...worksApi().artifacts.unarchive.mutationOptions(),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    ...worksApi().artifacts.delete.mutationOptions(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: worksApi().artifacts.list.key(),
      });
      await navigate("/artifacts", { replace: true });
    },
  });

  const handleArchiveToggle = useCallback(() => {
    if (!details.data) {
      return;
    }
    if (details.data.status === "archived") {
      unarchive.mutate({ id: artifactId });
    } else {
      archive.mutate({ id: artifactId });
    }
  }, [archive, artifactId, details.data, unarchive]);

  const openDelete = useCallback(() => setConfirmDelete(true), []);
  const closeDelete = useCallback(() => setConfirmDelete(false), []);
  const confirmRemove = useCallback(() => {
    remove.mutate({ id: artifactId });
  }, [artifactId, remove]);
  const handleOpen = useCallback(
    () => opener.open(artifactId),
    [artifactId, opener]
  );
  const handleOpenWith = useCallback(
    () => opener.openWith(artifactId),
    [artifactId, opener]
  );
  const selectPreview = useCallback(
    (file: ArtifactFileEntry) => setPreviewPath(file.path),
    []
  );
  const closePreview = useCallback(() => setPreviewPath(null), []);

  if (details.isLoading) {
    return <p className="text-muted-foreground text-sm">Loading artifact…</p>;
  }

  if (details.error || !details.data) {
    return (
      <div className="space-y-4">
        <Button asChild size="sm" variant="ghost">
          <Link to="/artifacts">
            <ArrowLeftIcon className="size-4" />
            Artifacts
          </Link>
        </Button>
        <p className="text-muted-foreground text-sm" role="alert">
          {details.error?.message ?? "Artifact not found."}
        </p>
      </div>
    );
  }

  const artifact = details.data;
  const { icon: Icon, label } = artifactKind(artifact.type);
  const busy = archive.isPending || unarchive.isPending || remove.isPending;
  const previewFile =
    previewPath === null
      ? undefined
      : artifact.files.find((entry) => entry.path === previewPath);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <Button asChild className="-ml-2.5" size="sm" variant="ghost">
            <Link to="/artifacts">
              <ArrowLeftIcon className="size-4" />
              Artifacts
            </Link>
          </Button>
          <div className="flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-muted/60">
              <Icon className="size-5 text-muted-foreground" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate font-sans font-semibold text-2xl tracking-tight">
                {artifact.name}
              </h1>
              <p className="text-muted-foreground text-xs">
                {label} · {artifact.status} · {formatBytes(artifact.byteLength)}{" "}
                · Updated {dateFormat.format(new Date(artifact.updatedAt))}
              </p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {artifact.status !== "archived" && (
            <>
              <Button
                disabled={busy || opener.state.step === "working"}
                onClick={handleOpen}
                size="sm"
              >
                <ExternalLinkIcon className="size-4" />
                Open
              </Button>
              <Button
                disabled={busy || opener.state.step === "working"}
                onClick={handleOpenWith}
                size="sm"
                variant="outline"
              >
                Open with…
              </Button>
            </>
          )}
          <Button
            disabled={busy}
            onClick={handleArchiveToggle}
            size="sm"
            variant="outline"
          >
            {artifact.status === "archived" ? (
              <>
                <ArchiveRestoreIcon className="size-4" />
                Restore
              </>
            ) : (
              <>
                <ArchiveIcon className="size-4" />
                Archive
              </>
            )}
          </Button>
          <Button
            disabled={busy}
            onClick={openDelete}
            size="sm"
            variant="destructive"
          >
            <Trash2Icon className="size-4" />
            Delete
          </Button>
        </div>
      </div>

      <MetadataEditor artifact={artifact} onSaved={invalidate} />

      <Card className="px-6" size="sm">
        <div className="flex items-center justify-between gap-4">
          <h2 className="font-medium text-sm">
            Files ({String(artifact.files.length)})
          </h2>
          <span className="text-muted-foreground text-xs">
            Loaded on demand
          </span>
        </div>
        {artifact.files.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            No files stored in this artifact yet.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="text-muted-foreground text-xs">
                  <th className="pr-4 pb-2 font-medium">Path</th>
                  <th className="pr-4 pb-2 font-medium">MIME</th>
                  <th className="pr-4 pb-2 font-medium">Size</th>
                  <th className="pr-4 pb-2 font-medium">Digest</th>
                  <th className="pb-2 text-right font-medium">Inspect</th>
                </tr>
              </thead>
              <tbody>
                {artifact.files.map((file) => (
                  <FileRow
                    file={file}
                    key={file.path}
                    onPreview={selectPreview}
                    selected={previewPath === file.path}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {previewFile !== undefined && (
        <FilePreviewPanel
          artifactId={artifact.id}
          digest={previewFile.digest}
          filePath={previewFile.path}
          onClose={closePreview}
        />
      )}

      <Card className="px-6" size="sm">
        <h2 className="font-medium text-sm">
          Versions ({String(artifact.versions.length)})
        </h2>
        {artifact.versions.length === 0 ? (
          <p className="text-muted-foreground text-xs">No versions recorded.</p>
        ) : (
          <ul className="divide-y divide-border/40 text-xs">
            {artifact.versions.map((version) => (
              <li
                className="flex flex-wrap items-center justify-between gap-2 py-2"
                key={version.id}
              >
                <div className="flex items-center gap-2">
                  <span className="font-medium">
                    v{String(version.revision)}
                  </span>
                  <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground">
                    {version.state}
                  </span>
                  {version.tag !== null && (
                    <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-primary">
                      {version.tag}
                    </span>
                  )}
                  <span className="font-mono text-muted-foreground">
                    {version.digest.slice(0, 10)}
                  </span>
                </div>
                <span className="text-muted-foreground">
                  {dateFormat.format(new Date(version.updatedAt))}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {confirmDelete && (
        <Dialog
          description={`Permanently delete "${artifact.name}" and its stored versions? This cannot be undone.`}
          onClose={closeDelete}
          title="Delete artifact"
        >
          {remove.error && (
            <p className="mt-3 text-destructive text-xs" role="alert">
              {remove.error.message}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <Button
              disabled={remove.isPending}
              onClick={closeDelete}
              variant="ghost"
            >
              Cancel
            </Button>
            <Button
              disabled={remove.isPending}
              onClick={confirmRemove}
              variant="destructive"
            >
              {remove.isPending ? "Deleting…" : "Delete permanently"}
            </Button>
          </div>
        </Dialog>
      )}
      <ArtifactOpenerDialog opener={opener} />
    </div>
  );
}
