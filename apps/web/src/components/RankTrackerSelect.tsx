"use client";

import { useRouter } from "next/navigation";

export function RankTrackerSelect({ label, value, options }: {
  label: string;
  value: string;
  options: { label: string; href: string }[];
}) {
  const router = useRouter();
  return (
    <label className="flex items-center gap-2 text-sm text-ink-2">
      {label}
      <select
        value={value}
        onChange={(event) => router.push(event.currentTarget.value, { scroll: false })}
        className="max-w-full rounded-md border border-edge bg-surface px-2 py-1.5 text-ink"
      >
        {options.map((option) => <option key={option.href} value={option.href}>{option.label}</option>)}
      </select>
    </label>
  );
}
