import { propertyName } from './ast.mjs';
import { find, owner, reaches, rule as createRule, same } from './flow.mjs';

const method = (node) => (node?.type === 'CallExpression' ? propertyName(node.callee) : undefined);
const receiver = (call) => call.callee.object;

export const rule = createRule(
  /ack|\\u/u,
  (source, report) => {
    const events = new Map();
    return {
      CallExpression(node) {
        const action = method(node);
        if (
          !['ack', 'ackAll', 'retry', 'retryAll'].includes(action) ||
          (node.arguments.length && action.startsWith('ack'))
        ) {
          return;
        }
        const fn = owner(node);
        if (!events.has(fn)) {
          events.set(fn, []);
        }
        const seen = events.get(fn);
        const match = seen.find(
          (prior) =>
            same(source, receiver(prior), receiver(node)) &&
            method(prior).startsWith('ack') !== action.startsWith('ack') &&
            reaches(prior, node, source),
        );
        seen.push(node);
        if (match) {
          report(
            node,
            'Both retry and acknowledgment are reachable for this message. Give each path one disposition.',
          );
          return;
        }
        if (!action.startsWith('ack')) {
          return;
        }
        for (let child = node; child && child !== fn; child = child.parent) {
          const parent = child.parent;
          if (parent.type === 'IfStatement' || parent.type === 'LogicalExpression') {
            break;
          }
          if (
            parent.type === 'TryStatement' &&
            child === parent.finalizer &&
            find(parent.block, (n) => n.type === 'AwaitExpression')
          ) {
            report(
              node,
              'This finally block acknowledges even when work rejects. Acknowledge after successful completion or explicitly handle the failure.',
            );
            break;
          }
          if (parent.type === 'BlockStatement' && child.type === 'ExpressionStatement') {
            const next = parent.body[parent.body.indexOf(child) + 1];
            if (
              next &&
              find(
                next,
                (item) =>
                  item.type === 'AwaitExpression' &&
                  find(
                    item.argument,
                    (call) =>
                      call.type === 'CallExpression' &&
                      ['run', 'batch', 'put', 'send', 'write', 'commit'].includes(method(call)),
                  ),
              )
            ) {
              report(
                node,
                'This message is acknowledged before an awaited write. Commit the work first.',
              );
              break;
            }
          }
        }
      },
    };
  },
  {
    type: 'problem',
    docs: {
      description:
        'Disallow unsafe queue acknowledgments (unconditional ack in finally, ack before an awaited write, or reachable retry and ack on the same path).',
    },
  },
);

export default {
  meta: { name: 'oxlint-no-unsafe-queue-ack' },
  rules: {
    'no-unsafe-queue-ack': rule,
  },
};
