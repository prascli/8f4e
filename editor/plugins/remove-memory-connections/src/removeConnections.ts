import {
	ArgumentType,
	type CompilerASTLine,
	type CompileTimeOperand,
	isArrayMemoryDeclarationLine,
	isScalarMemoryDeclarationLine,
} from '@8f4e/language-spec';
import { parseInstructionTokens, parseLine, prepareSourceLines } from '@8f4e/tokenizer';

function parseSourceLine(line: string, lineNumber: number): CompilerASTLine | undefined {
	const result = parseLine(line, lineNumber);
	return result.ok ? result.value : undefined;
}

function splitComment(line: string): { body: string; comment?: string } {
	let isString = false;
	let isEscaped = false;

	for (let index = 0; index < line.length; index++) {
		const char = line[index];
		if (isEscaped) {
			isEscaped = false;
			continue;
		}
		if (char === '\\' && isString) {
			isEscaped = true;
			continue;
		}
		if (char === '"') {
			isString = !isString;
			continue;
		}
		if (char === ';' && !isString) {
			return {
				body: line.slice(0, index),
				comment: line.slice(index + 1),
			};
		}
	}

	return { body: line };
}

function getMemoryDefaultArgumentStartIndex(parsedLine: CompilerASTLine): number | undefined {
	if (isArrayMemoryDeclarationLine(parsedLine)) {
		return 2;
	}

	if (!isScalarMemoryDeclarationLine(parsedLine)) {
		return undefined;
	}

	const [firstArg] = parsedLine.arguments;
	return firstArg?.type === ArgumentType.IDENTIFIER && firstArg.referenceKind === 'plain' ? 1 : undefined;
}

function isIntermodularOperand(operand: CompileTimeOperand): boolean {
	return operand.type === ArgumentType.IDENTIFIER && operand.scope === 'intermodule';
}

function isIntermodularMemorySourceArgument(argument: CompilerASTLine['arguments'][number]): boolean {
	if (argument.type === ArgumentType.IDENTIFIER) {
		return argument.scope === 'intermodule';
	}

	return (
		argument.type === ArgumentType.COMPILE_TIME_EXPRESSION &&
		(isIntermodularOperand(argument.left) || (argument.right !== undefined && isIntermodularOperand(argument.right)))
	);
}

function removeTokenIndexesFromLine(
	line: string,
	tokens: readonly string[],
	removedTokenIndexes: ReadonlySet<number>
): string | undefined {
	const { body, comment } = splitComment(line);
	const leadingWhitespace = body.match(/^\s*/)?.[0] ?? '';
	const keptTokens = tokens.filter((_token, tokenIndex) => !removedTokenIndexes.has(tokenIndex));
	const isBareContinuation = keptTokens.length === 1 && keptTokens[0] === '-';

	if (keptTokens.length === 0 || isBareContinuation) {
		return comment !== undefined ? `${leadingWhitespace};${comment}` : undefined;
	}

	const updatedLine = `${leadingWhitespace}${keptTokens.join(' ')}`;

	return comment !== undefined ? `${updatedLine} ;${comment}` : updatedLine;
}

export function removeIntermodularMemoryConnectionsFromCode(code: readonly string[]): string[] | undefined {
	const prepared = prepareSourceLines(code);
	const physicalLineIndexesByOwner = new Map<number, number[]>();

	for (let lineIndex = 0; lineIndex < code.length; lineIndex++) {
		const ownerIndex = prepared.instructionLineBySourceLine[lineIndex];
		if (ownerIndex === undefined) continue;

		const indexes = physicalLineIndexesByOwner.get(ownerIndex);
		if (indexes) {
			indexes.push(lineIndex);
		} else {
			physicalLineIndexesByOwner.set(ownerIndex, [lineIndex]);
		}
	}

	const editedLines = new Map<number, string>();
	const removedLines = new Set<number>();

	for (const sourceLine of prepared.lines) {
		const ownerIndex = sourceLine.lineNumber;
		const parsedLine = parseSourceLine(sourceLine.line, ownerIndex + 1);
		if (!parsedLine) continue;

		const defaultArgumentStartIndex = getMemoryDefaultArgumentStartIndex(parsedLine);
		if (defaultArgumentStartIndex === undefined) continue;

		const removedArgumentIndexes = new Set<number>();
		for (let argumentIndex = defaultArgumentStartIndex; argumentIndex < parsedLine.arguments.length; argumentIndex++) {
			if (isIntermodularMemorySourceArgument(parsedLine.arguments[argumentIndex])) {
				removedArgumentIndexes.add(argumentIndex);
			}
		}
		if (removedArgumentIndexes.size === 0) continue;

		const physicalLineIndexes = physicalLineIndexesByOwner.get(ownerIndex);
		if (!physicalLineIndexes) continue;

		const tokensByLine: Array<{ lineIndex: number; tokens: string[] }> = [];
		let parseFailed = false;
		for (const lineIndex of physicalLineIndexes) {
			const tokens = parseInstructionTokens(code[lineIndex], lineIndex + 1);
			if (!tokens.ok) {
				parseFailed = true;
				break;
			}
			tokensByLine.push({ lineIndex, tokens: tokens.value });
		}
		if (parseFailed) continue;

		const totalArguments = tokensByLine.reduce((count, entry) => count + Math.max(entry.tokens.length - 1, 0), 0);
		if (totalArguments !== parsedLine.arguments.length) continue;

		const localEdits: Array<{ lineIndex: number; line: string | undefined }> = [];
		let argumentOffset = 0;
		for (const entry of tokensByLine) {
			const argumentCount = Math.max(entry.tokens.length - 1, 0);
			const removedTokenIndexes = new Set<number>();
			for (let localArgumentIndex = 0; localArgumentIndex < argumentCount; localArgumentIndex++) {
				if (removedArgumentIndexes.has(argumentOffset + localArgumentIndex)) {
					removedTokenIndexes.add(localArgumentIndex + 1);
				}
			}
			argumentOffset += argumentCount;

			if (removedTokenIndexes.size === 0) continue;
			localEdits.push({
				lineIndex: entry.lineIndex,
				line: removeTokenIndexesFromLine(code[entry.lineIndex], entry.tokens, removedTokenIndexes),
			});
		}
		if (localEdits.length === 0) continue;

		for (const edit of localEdits) {
			if (edit.line === undefined) {
				removedLines.add(edit.lineIndex);
				editedLines.delete(edit.lineIndex);
			} else {
				editedLines.set(edit.lineIndex, edit.line);
			}
		}
	}

	if (editedLines.size === 0 && removedLines.size === 0) return undefined;

	const updatedCode: string[] = [];
	for (let lineIndex = 0; lineIndex < code.length; lineIndex++) {
		if (removedLines.has(lineIndex)) continue;
		updatedCode.push(editedLines.get(lineIndex) ?? code[lineIndex]);
	}

	return updatedCode;
}

export function hasIntermodularMemoryConnections(code: readonly string[]): boolean {
	return removeIntermodularMemoryConnectionsFromCode(code) !== undefined;
}
