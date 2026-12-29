import { createMemo, For } from 'solid-js';
import { Dynamic, type JSX } from '@solidjs/web';
import { lexer, type MarkedToken, type Token, type Tokens } from 'marked';

// Tokens become elements directly. Raw HTML in a skill stays visible as text
// because agents read it that way, and nothing here can inject markup.
function Nodes(props: { tokens: Token[] | undefined }): JSX.Element {
  return <For each={props.tokens ?? []}>{(token) => node(token)}</For>;
}
function decode(text: string) {
  // Only a matched entity is parsed, never the surrounding text.
  return text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);/gi, (entity) => {
    const field = document.createElement('textarea');
    field.innerHTML = entity;
    return field.value;
  });
}
function link(token: Tokens.Link | Tokens.Image) {
  const label = 'tokens' in token ? token.tokens : undefined;
  const text = label?.length ? <Nodes tokens={label} /> : token.text;
  return /^(https?:|mailto:)/i.test(token.href) ? (
    <a href={token.href} target="_blank" rel="noopener noreferrer">
      {text}
    </a>
  ) : (
    <>{text}</>
  );
}
function table(token: Tokens.Table) {
  return (
    <div class="markdown-table">
      <table>
        <thead>
          <tr>
            <For each={token.header}>
              {(cell) => (
                <th>
                  <Nodes tokens={cell.tokens} />
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <For each={token.rows}>
            {(row) => (
              <tr>
                <For each={row}>
                  {(cell) => (
                    <td>
                      <Nodes tokens={cell.tokens} />
                    </td>
                  )}
                </For>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  );
}
function list(token: Tokens.List) {
  const items = (
    <For each={token.items}>
      {(item) => (
        <li>
          <Nodes tokens={item.tokens} />
        </li>
      )}
    </For>
  );
  return token.ordered ? (
    <ol start={token.start === '' ? 1 : token.start}>{items}</ol>
  ) : (
    <ul>{items}</ul>
  );
}
function node(raw: Token): JSX.Element {
  // Marked's Token union ends in an open-ended Generic, so it cannot narrow.
  const token = raw as MarkedToken;
  switch (token.type) {
    case 'space':
    case 'def':
      return null;
    case 'heading':
      // The skill's own name is the h3 above this content.
      return (
        <Dynamic
          component={`h${String(Math.min(token.depth + 3, 6))}` as 'h4'}
          data-depth={token.depth}
        >
          <Nodes tokens={token.tokens} />
        </Dynamic>
      );
    case 'paragraph':
      return (
        <p>
          <Nodes tokens={token.tokens} />
        </p>
      );
    case 'list':
      return list(token);
    case 'table':
      return table(token);
    case 'blockquote':
      return (
        <blockquote>
          <Nodes tokens={token.tokens} />
        </blockquote>
      );
    case 'code':
      return (
        <pre>
          <code>{token.text}</code>
        </pre>
      );
    case 'hr':
      return <hr />;
    case 'br':
      return <br />;
    case 'strong':
      return (
        <strong>
          <Nodes tokens={token.tokens} />
        </strong>
      );
    case 'em':
      return (
        <em>
          <Nodes tokens={token.tokens} />
        </em>
      );
    case 'del':
      return (
        <del>
          <Nodes tokens={token.tokens} />
        </del>
      );
    case 'escape':
      return token.text;
    case 'codespan':
      return <code>{token.text}</code>;
    case 'checkbox':
      return token.checked ? '☑ ' : '☐ ';
    case 'link':
    case 'image':
      return link(token);
    case 'text':
      return 'tokens' in token ? (
        <Nodes tokens={token.tokens} />
      ) : (
        decode(token.text)
      );
    case 'html':
    case 'list_item':
      return token.raw;
  }
}

export default function Markdown(props: { text: string }) {
  const tokens = createMemo(() => lexer(props.text));
  return (
    <div class="markdown">
      <Nodes tokens={tokens()} />
    </div>
  );
}
