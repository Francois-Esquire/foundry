import { Text } from "~/components/ui/text";

export function WorkStatus({
  busy,
  error,
  label,
}: {
  readonly busy: boolean;
  readonly error?: string;
  readonly label: string;
}) {
  const message = busy ? label : error;
  return message ? (
    <Text flexShrink={0} height={1} truncate wrapMode="none">
      {message}
    </Text>
  ) : null;
}
