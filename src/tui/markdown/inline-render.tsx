/**
 * Inline tokens → Ink <Text> elements. Shared by render.tsx (paragraphs,
 * headings, lists, quotes) and table.tsx (cell content).
 */
import React from "react";
import { Text } from "ink";
import { theme } from "../theme.js";
import { tokenizeInline } from "./inline.js";

/** Render inline markdown as nested Ink <Text> elements.
 * `color` = ink for the PLAIN segments (Ink does not inherit a foreground, so
 * callers pass theme.text / theme.dim explicitly — otherwise unstyled bytes
 * follow the terminal's OSC-10 default and drift from the palette). */
export function renderInline(text: string, keyPrefix: string, color?: string): React.ReactNode[] {
  const nodes = tokenizeInline(text).map((token, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case "code":
        return <Text key={key} color={theme.code}>{token.text}</Text>;
      case "bold":
        return <Text key={key} bold color={theme.text}>{token.text}</Text>;
      case "italic":
        return <Text key={key} italic color={theme.text}>{token.text}</Text>;
      case "strike":
        return <Text key={key} strikethrough color={theme.dim}>{token.text}</Text>;
      case "link":
        return (
          <Text key={key}>
            <Text color={theme.user} underline>{token.text}</Text>
            <Text color={theme.dim}> ({token.url})</Text>
          </Text>
        );
      default:
        return token.text;
    }
  });
  return color === undefined ? nodes : [<Text key={`${keyPrefix}-plain`} color={color}>{nodes}</Text>];
}
