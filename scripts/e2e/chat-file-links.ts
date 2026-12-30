import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { markdownRemarkPlugins } from "../../apps/desktop/src/lib/markdown-blocks";
import { rehypePlugins } from "../../apps/desktop/src/lib/markdown-rehype";
import { remarkNormalizeWrappedMarkdownLinkDestinations } from "../../apps/desktop/src/lib/markdown-link-destinations";
import { markdownImageFileTarget, remarkLocalImagePaths } from "../../apps/desktop/src/lib/markdown-image-paths";
import { markdownLinkFileTarget, remarkChatFileLinks } from "../../apps/desktop/src/lib/chat-links";

export function renderChatFileRefs(destination: string, workspace: string) {
  const markup = renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [
      ...markdownRemarkPlugins, remarkNormalizeWrappedMarkdownLinkDestinations,
      remarkLocalImagePaths, remarkChatFileLinks(workspace),
    ],
    rehypePlugins,
    children: `[File](${destination}) ![Preview](${destination})`,
  }));
  const href = markup.match(/<a href="([^"]+)"/)?.[1];
  const src = markup.match(/<img src="([^"]+)"/)?.[1];
  if (!href || !src) throw new Error("A local chat reference was lost during rendering: " + markup);
  return {
    link: markdownLinkFileTarget(href, workspace, undefined)?.path,
    image: markdownImageFileTarget(src, workspace),
  };
}
