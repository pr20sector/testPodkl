import { Fragment } from 'react';

interface HighlightTextProps {
  text: string;
  query?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function HighlightText({ text, query }: HighlightTextProps) {
  if (!text) {
    return null;
  }

  const trimmed = (query || '').trim();
  if (!trimmed) {
    return <>{text}</>;
  }

  const tokens = Array.from(
    new Set(
      trimmed
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  ).sort((a, b) => b.length - a.length);

  if (tokens.length === 0) {
    return <>{text}</>;
  }

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern);

  if (parts.length === 1) {
    return <>{text}</>;
  }

  return (
    <>
      {parts.map((part, idx) => {
        if (!part) {
          return null;
        }
        const isMatch = tokens.some((token) => part.toLowerCase() === token.toLowerCase());
        if (isMatch) {
          return (
            <mark
              key={idx}
              className="bg-amber-200 text-slate-950 rounded-xs px-0.5 font-semibold"
            >
              {part}
            </mark>
          );
        }
        return <Fragment key={idx}>{part}</Fragment>;
      })}
    </>
  );
}
