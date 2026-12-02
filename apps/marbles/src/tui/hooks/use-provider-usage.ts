import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderUsageSubTab } from "~/components/blocks/provider-usage";
import type { ProviderUsageReport } from "~/model/provider-usage";

export type ProviderUsageLoader = (options?: {
  readonly force?: boolean;
}) => Promise<ProviderUsageReport>;

export interface ProviderUsageState {
  readonly error?: string;
  readonly loading: boolean;
  readonly move: (by: number) => void;
  readonly query: string;
  readonly refresh: (force?: boolean) => void;
  readonly report?: ProviderUsageReport;
  readonly selectAccount: (name: string) => void;
  readonly selectedAccount?: string;
  readonly setQuery: (value: string) => void;
  readonly setSubTab: (tab: ProviderUsageSubTab) => void;
  readonly subTab: ProviderUsageSubTab;
  readonly toggleSubTab: () => void;
}

export function useProviderUsage(
  active: boolean,
  loader: ProviderUsageLoader | undefined
): ProviderUsageState {
  const [report, setReport] = useState<ProviderUsageReport | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [subTab, setSubTab] = useState<ProviderUsageSubTab>("accounts");
  const [selected, setSelected] = useState<string | undefined>();
  const [query, setQuery] = useState("");
  const requestId = useRef(0);

  const refresh = useCallback(
    (force = false) => {
      if (!loader) {
        return;
      }
      const id = requestId.current + 1;
      requestId.current = id;
      setLoading(true);
      setError(undefined);
      loader({ force })
        .then((next) => {
          if (requestId.current !== id) {
            return;
          }
          setReport(next);
          setSelected((current) =>
            current && next.accounts.some((account) => account.name === current)
              ? current
              : next.accounts[0]?.name
          );
          setLoading(false);
        })
        .catch((caught: unknown) => {
          if (requestId.current !== id) {
            return;
          }
          setError(caught instanceof Error ? caught.message : String(caught));
          setLoading(false);
        });
    },
    [loader]
  );

  useEffect(() => {
    if (active && loader && report === undefined && !loading) {
      refresh(false);
    }
  }, [active, loader, loading, refresh, report]);

  const move = useCallback(
    (by: number) => {
      if (subTab !== "accounts" || !report || report.accounts.length === 0) {
        return;
      }
      const names = report.accounts.map((account) => account.name);
      const index = selected ? names.indexOf(selected) : 0;
      const clamped = Math.max(
        0,
        Math.min(names.length - 1, (index === -1 ? 0 : index) + by)
      );
      setSelected(names[clamped]);
    },
    [report, selected, subTab]
  );

  const toggleSubTab = useCallback(() => {
    setSubTab((current) => (current === "accounts" ? "prices" : "accounts"));
  }, []);

  return {
    error,
    loading,
    move,
    query,
    refresh,
    report,
    selectAccount: setSelected,
    selectedAccount: selected ?? report?.accounts[0]?.name,
    setQuery,
    setSubTab,
    subTab,
    toggleSubTab,
  };
}
