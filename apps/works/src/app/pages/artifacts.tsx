import { useParams } from "react-router";
import { ArtifactDetail } from "~/app/artifacts/artifact-detail";
import { ArtifactExplorer } from "~/app/artifacts/artifact-explorer";
import { VignettePage } from "~/app/layout/page-vignette";

export function ArtifactsPage() {
  const { artifactId } = useParams<{ artifactId?: string }>();
  return (
    <VignettePage
      viewportClassName="relative min-h-full"
      vignette={{
        edgeStrength: 36,
        focalY: 30,
        radiusX: 95,
        radiusY: 90,
        spread: 75,
      }}
    >
      <div className="mx-auto w-full max-w-5xl px-8 py-10">
        {artifactId ? (
          <ArtifactDetail artifactId={artifactId} />
        ) : (
          <ArtifactExplorer />
        )}
      </div>
    </VignettePage>
  );
}
