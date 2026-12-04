// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

describe('Internal worker modules are not Server Actions', () => {
    it.each(['src/ai/handle-patient-reply.ts', 'src/ai/handlers/welcome-handler.ts', 'src/ai/handlers/opt-out-handler.ts', 'src/ai/flows/generate-chatbot-reply.ts', 'src/ai/flows/generate-clinical-summary.ts', 'src/ai/flows/extract-lab-results.ts', 'src/lib/manual-whatsapp-store.ts'])
        ('keeps %s behind the authenticated route boundary', file => {
            const source = ts.createSourceFile(file, readFileSync(resolve(file), 'utf8'), ts.ScriptTarget.Latest, true);
            const directives = source.statements.filter(ts.isExpressionStatement)
                .filter(statement => ts.isStringLiteral(statement.expression))
                .map(statement => (statement.expression as ts.StringLiteral).text);
            expect(directives).not.toContain('use server');
        });

    it.each(['generate-chatbot-reply', 'generate-clinical-summary', 'extract-lab-results'])
        ('does not expose %s through the client action barrel', flow => {
        const source = ts.createSourceFile('actions.ts', readFileSync(resolve('src/ai/actions.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
        const exportedModules = source.statements.filter(ts.isExportDeclaration)
            .map(statement => statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
                ? statement.moduleSpecifier.text : '');
        expect(exportedModules).not.toContain(`./flows/${flow}`);
    });

    it('does not register a privileged reminder tool in the read-only generation flow', () => {
        const source = ts.createSourceFile('flow.ts', readFileSync(resolve('src/ai/flows/generate-chatbot-reply.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
        const tools: string[] = [];
        function visit(node: ts.Node) {
            if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
                && node.expression.name.text === 'defineTool') tools.push(node.expression.getText(source));
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
                && node.moduleSpecifier.text.includes('schedule-reminder')) tools.push(node.moduleSpecifier.text);
            ts.forEachChild(node, visit);
        }
        visit(source);
        expect(tools).toEqual([]);
    });
});
