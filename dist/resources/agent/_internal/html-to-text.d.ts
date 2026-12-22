export declare function decodeEntities(s: string): string;
/**
 * Strip scripts/styles/tags from HTML and return collapsed plain text.
 * `maxChars` truncates the final string (appends a truncation marker).
 */
export declare function htmlToText(html: string, maxChars?: number): string;
export declare function truncateText(s: string, maxChars: number): string;
//# sourceMappingURL=html-to-text.d.ts.map