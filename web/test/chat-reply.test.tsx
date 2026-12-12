// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatReply } from '../src/ChatReply';

afterEach(cleanup);

it('formats CommonMark as semantic text, lists, and literal code', () => {
  const { container } = render(<ChatReply onReviewYAML={vi.fn()} text={[
    '# What changed?', 'A **strong** signal, an *important* detail and `inline <b>code</b>`.',
    '', '3. Check pods', '4. Check events', '   - Look for failures', '', '> A quoted note.',
    '', '```sh', 'echo "**not bold**" && echo "<b>not HTML</b>"', '```',
  ].join('\n')}/>);
  expect(screen.getByRole('heading', { name: 'What changed?', level: 4 })).toBeTruthy();
  expect(container.querySelector('strong')?.textContent).toBe('strong');
  expect(container.querySelector('em')?.textContent).toBe('important');
  expect(container.querySelector('p code')?.textContent).toBe('inline <b>code</b>');
  expect(container.querySelector('ol')?.start).toBe(3);
  expect(container.querySelector('ol li ul li')?.textContent).toBe('Look for failures');
  expect(container.querySelector('blockquote')?.textContent).toBe('A quoted note.');
  expect(container.querySelector('pre code')?.textContent).toBe('echo "**not bold**" && echo "<b>not HTML</b>"\n');
});

it('allows only explicit web links; refuses active HTML, remote embeds, and unsafe or relative links', () => {
  const { container } = render(<ChatReply onReviewYAML={vi.fn()} text={[
    '<img src="https://invalid.example/a"> <iframe src="https://invalid.example/b"></iframe>',
    '<script>doNotExecute()</script>', '![diagram](https://invalid.example/pixel) ![reference image][ref]',
    '[unsafe](jav&#x61;script:alert%281%29) [data](data:text/html,test) [relative](/api/write) [network](//example.com)',
    '[Docs](https://kubernetes.io/docs/) and [guide][ref]', '', '[ref]: http://example.org/guide',
  ].join('\n')}/>);
  expect(container.textContent).toContain('<script>doNotExecute()</script>');
  expect(container.textContent).toContain('diagram reference image');
  expect(container.textContent).toContain('unsafe data relative network');
  expect(container.querySelector('img, iframe, script, [src], [onload]')).toBeNull();
  expect(screen.getAllByRole<HTMLAnchorElement>('link').map(a => [a.textContent, a.href, a.rel])).toEqual([
    ['Docs', 'https://kubernetes.io/docs/', 'noopener noreferrer'], ['guide', 'http://example.org/guide', 'noopener noreferrer'],
  ]);
});

it('preserves literal scalar content, whitespace and CRLF in the code and reviewed YAML', () => {
  const review = vi.fn();
  const yaml = 'apiVersion: v1\r\nkind: ConfigMap\r\ndata:\r\n  sample: |+\r\n    **raw**\r\n    <svg>  \r\n\r\n';
  const { container } = render(<ChatReply onReviewYAML={review} text={'   ````yaml\r\n' + yaml + '   `````   \r\n'}/>);
  expect(container.querySelector('pre code')?.textContent).toBe(yaml);
  expect(container.querySelector('svg:not(button svg), pre strong')).toBeNull();
  expect(review).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Review in Deploy' }));
  expect(review).toHaveBeenCalledWith(yaml);
});

it('ignores a fence lookalike inside an unclosed YAML literal', () => {
  const yaml = 'apiVersion: v1\nkind: ConfigMap\ndata:\n  example: |\n    ~~~\n';
  render(<ChatReply text={'~~~yaml\n' + yaml} onReviewYAML={vi.fn()}/>);
  expect(screen.queryByRole('button')).toBeNull();
});

it('strips only Markdown quote prefixes when reviewing a nested manifest', () => {
  const review = vi.fn(), yaml = 'apiVersion: v1\nkind: ConfigMap\ndata:\n  note: |\n    > Literal text\n';
  const quoted = ('~~~yaml\n' + yaml + '~~~').split('\n').map(line => '> ' + line).join('\n');
  render(<ChatReply text={quoted} onReviewYAML={review}/>);
  fireEvent.click(screen.getByRole('button', { name: 'Review in Deploy' }));
  expect(review).toHaveBeenCalledWith(yaml);
});
