import ignore = require("ignore");

export interface GitignoreSource {
    /** Directory containing the .gitignore, relative to the workspace root. */
    directory: string;
    content: string;
}

function normalizeGitignore(content: string): string {
    // node-ignore does not recognize POSIX digit/letter classes or a class
    // containing only a closing bracket. Normalize the exact equivalents.
    const asciiClasses: Record<string, string> = {
        alnum: "A-Za-z0-9", alpha: "A-Za-z", digit: "0-9", lower: "a-z",
        upper: "A-Z", xdigit: "A-Fa-f0-9"
    };
    return content.replace(/^\uFEFF/, "").replace(/\\.|\[\[:(alnum|alpha|digit|lower|upper|xdigit):\]\]|\[\]\]/g,
        (match, name: string | undefined) => name ? `[${asciiClasses[name]}]` : match === "[]]" ? "\\]" : match);
}

export function createGitignoreMatcher(sources: readonly GitignoreSource[]): ignore.Ignore {
    const matcher = ignore({ ignorecase: false });
    // Parents must precede children. Rules from unrelated directories do not overlap.
    const depth = (directory: string) => directory ? directory.split("/").length : 0;
    const ordered = [...sources].sort((a, b) => depth(a.directory) - depth(b.directory));
    for (const { directory, content: rawContent } of ordered) {
        const content = normalizeGitignore(rawContent);
        if (!directory) {
            matcher.add(content);
            continue;
        }
        // Scope each nested rule to its own directory without treating a directory
        // name as glob syntax. Feed all rules into one matcher so a child can't be
        // re-included while any ancestor directory remains ignored.
        const prefix = directory.replace(/[\\*?\[]/g, "\\$&");
        for (const line of content.split(/\r?\n/)) {
            if (!line.trim() || line.startsWith("#")) {
                continue;
            }
            const negation = line.startsWith("!") ? "!" : "";
            const pattern = line.slice(negation.length);
            if (!pattern.trim() || pattern === "/") {
                continue;
            }
            const hasPath = pattern.replace(/\/ *$/, "").includes("/");
            // Bare **/ matches descendant directories, never the containing
            // directory itself. A prefixed /<dir>/**/ would also match <dir>/.
            const scoped = /^\*\*\/ *$/.test(pattern) ? "**/*/" : hasPath ? pattern.replace(/^\//, "") : `**/${pattern}`;
            matcher.add(`${negation}/${prefix}/${scoped}`);
        }
    }
    return matcher;
}
