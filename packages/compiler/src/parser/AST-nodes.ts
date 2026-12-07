/**
 * @fileoverview Contains all the AST node interfaces for the Katnip parser.
 */

// Base node interfaces 
export interface AST {
    body: StatementNode[];
}

export interface NodeBase {
    type: string;
    loc: SourceLocation;
    comment?: CommentNode;
}

export interface SourceLocation {
    start: { line: number; column: number };
    end: { line: number; column: number };
}

export interface CommentNode {
    type: "Comment";
    loc: SourceLocation;
    content: string;
    isExpanded: boolean;
}

export interface SingleTypeNode extends NodeBase {
    type: "Type";
    typeName: string;
    typeParams?: TypeNode[];
}

export interface UnionTypeNode extends NodeBase {
    type: "UnionType";
    left: TypeNode;
    right: TypeNode;
}

export interface TupleTypeNode extends NodeBase {
    type: "TupleType";
    elements: TypeNode[];
}

export type TypeNode = SingleTypeNode | UnionTypeNode | TupleTypeNode;

// Procedure nodes 
export interface ProcedureDeclarationNode extends NodeBase {
    type: "ProcedureDeclaration";
    access: AccessModifier;
    name: string;
    decorators: DecoratorNode[];
    parameters: ParameterNode[];
    returnType: TypeNode | null;
    body: BlockNode;
}

export interface DecoratorNode extends NodeBase {
    type: "Decorator";
    name: string;
    value: ExpressionNode;
}

export interface ParameterNode extends NodeBase {
    type: "Parameter";
    name: string;
    paramType: TypeNode;
    default?: ExpressionNode;
}

// Enum Nodes
export interface EnumMemberNode {
    name: string;
    value: string | number;
}

export interface EnumDeclarationNode extends NodeBase {
    type: "EnumDeclaration";
    access: AccessModifier;
    name: string;
    members: EnumMemberNode[];
}

// Struct Nodes
export interface StructFieldNode extends NodeBase {
    type: "StructField";
    name: string;
    fieldType: TypeNode | null;
    default: ExpressionNode | null;
}

export interface StructDeclarationNode extends NodeBase {
    type: "StructDeclaration";
    access: AccessModifier;
    name: string;
    fields: StructFieldNode[];
}

// Statement Nodes
export type StatementNode =
    | ExpressionStatementNode
    | VariableDeclarationNode
    | VariableAssignmentNode
    | HandlerStatementNode
    | IfStatementNode
    | WhileStatementNode
    | DoWhileStatementNode
    | ForeverStatementNode
    | RepeatStatementNode
    | ForStatementNode
    | ProcedureDeclarationNode
    | EnumDeclarationNode
    | StructDeclarationNode
    | SwitchDeclarationNode
    | CaseDeclarationNode
    | DefaultCaseDeclarationNode
    | SpriteDeclarationNode
    | ImportDeclarationNode
    | AssetDeclarationNode
    | ExtensionDeclarationNode
    | ReturnStatementNode
    | ErrorStatementNode;

export type StatementNodeType = StatementNode[]

export interface BlockNode extends NodeBase {
    type: "Block";
    body: StatementNode[];
}

export interface BlockStatementBase extends NodeBase {
    body: BlockNode;
}

export interface HandlerStatementNode extends BlockStatementBase {
    type: "HandlerStatement";
    call: CallExpressionNode;
}

export interface ElifClauseNode extends NodeBase {
    type: "ElifClause";
    condition: ExpressionNode;
    block: BlockNode;
}

export interface IfStatementNode extends NodeBase {
    type: "IfStatement";
    condition: ExpressionNode;
    thenBlock: BlockNode;
    elifs: ElifClauseNode[];
    elseBlock: BlockNode | null;
}

export interface WhileStatementNode extends BlockStatementBase {
    type: "WhileStatement";
    condition: ExpressionNode;
}

export interface DoWhileStatementNode extends BlockStatementBase {
    type: "DoWhileStatement";
    condition: ExpressionNode;
}

export interface ForeverStatementNode extends BlockStatementBase {
    type: "ForeverStatement";
}

export interface RepeatStatementNode extends BlockStatementBase {
    type: "RepeatStatement";
    times: ExpressionNode;
}

export interface ForStatementNode extends BlockStatementBase {
    type: "ForStatement";
    pattern: (IdentifierExpressionNode | TupleExpressionNode);
    iterable: ExpressionNode;
}

export interface ExpressionStatementNode extends NodeBase {
    type: "ExpressionStatement";
    expression: ExpressionNode;
}

export interface ReturnStatementNode extends NodeBase {
    type: "ReturnStatement";
    argument: ExpressionNode | null;
}

export enum VariableDeclarationType {
    private = "private",
    public = "public"
}

export type AccessModifier = VariableDeclarationType;

export function isPublicVar(node: StatementNode): node is VariableDeclarationNode {
    return node.type === "VariableDeclaration" && node.access === VariableDeclarationType.public;
}

export interface VariableDeclarationNode extends NodeBase {
    type: "VariableDeclaration";
    access: VariableDeclarationType;
    name: string;
    /** `public cloud x: num`: a Scratch cloud variable, synced to every viewer. Its Scratch name gets the ☁ prefix. */
    cloud?: boolean;
    /** `public x as "my x": num`: the name Scratch shows and looks up, when it isn't `name`. */
    scratchName?: string;
    varType: TypeNode | null;
    initializer: ExpressionNode | null;
}

export interface VariableAssignmentNode extends NodeBase {
    type: "VariableAssignment";
    operator: AssignmentOperator;
    left: ExpressionNode;
    right: ExpressionNode;
}

export interface CaseDeclarationNode extends BlockStatementBase {
    type: "CaseDeclaration";
    values: ExpressionNode[];
}

export interface DefaultCaseDeclarationNode extends BlockStatementBase {
    type: "DefaultCaseDeclaration";
}

export interface SwitchDeclarationNode extends NodeBase {
    type: "SwitchDeclaration";
    value: ExpressionNode;
    body: (CaseDeclarationNode | DefaultCaseDeclarationNode)[];
}

export interface SpriteDeclarationNode extends BlockStatementBase {
  type: "SpriteDeclaration";
  name: string;
  /** `sprite Text as "Text & Cloud"`: the name Scratch shows and looks the sprite up by, when it isn't `name`. */
  scratchName?: string;
}

export interface ImportDeclarationNode extends NodeBase {
    type: "ImportDeclaration";
    specifier: string;
    /** Span of the quoted specifier, so resolution errors underline the path itself. */
    specifierLoc: SourceLocation;
    alias?: string;
    /** `import f, Cat from "..."`: only these public names (or sprites) come in, unprefixed. */
    names?: ImportedName[];
}

/** One entry of an import list. Only a sprite may be renamed (`Cat as Kitty`), and it is emitted under the new name. */
export interface ImportedName {
    name: string;
    alias?: string;
}

/**
 * `extension websocket = "https://example.com/ws.js";`
 * Declares that this project's blocks may use the `websocket_*` opcodes, and where to fetch the
 * extension from. The URL is optional: Scratch's own extensions (pen, music, ...) are built in.
 */
export interface ExtensionDeclarationNode extends NodeBase {
    type: "ExtensionDeclaration";
    /** Opcode prefix the extension's blocks use, e.g. "websocket" for `websocket_connect`. */
    name: string;
    url?: string;
}

export interface AssetDeclarationNode extends NodeBase {
    type: "AssetDeclaration";
    kind: "costume" | "sound";
    specifier: string;
    specifierLoc: SourceLocation;
    alias?: string;
}

export interface ErrorStatementNode extends NodeBase {
    type: "ErrorStatement";
    message: string;
}

// Expression Nodes 
export type ExpressionNode =
  | IdentifierExpressionNode
  | LiteralExpressionNode
  | InterpolatedStringExpressionNode
  | BinaryExpressionNode
  | CallExpressionNode
  | IndexerAccessNode
  | SliceAccessNode
  | UnaryExpressionNode
  | MemberExpressionNode
  | ListExpressionNode
  | DictExpressionNode
  | TupleExpressionNode
  | EmptyExpressionNode
  | ErrorExpressionNode;

export interface IdentifierExpressionNode extends NodeBase {
    type: "Identifier";
    name: string;
}

export interface LiteralExpressionNode extends NodeBase {
    type: "Literal";
    value: string | number | boolean | null;
    valueType: "String" | "Number" | "Boolean" | "Null";
    /** Source text of a whole number written with a decimal point. Scratch treats `1.0` and `1` differently. */
    raw?: string;
}

export interface InterpolatedStringExpressionNode extends NodeBase {
    type: "InterpolatedString";
    parts: (string | ExpressionNode)[];
}

export type BinaryOperator =
    | "+" | "-" | "*" | "/" | "%" | "**" // arithmetic
    | "==" | "!=" | "<" | ">" | "<=" | ">=" // comparison
    | "&&" | "||" | "!&" | "!|" | "!^" | "^"; // logical

export type AssignmentOperator =
    | "=" | "+=" | "-=" | "*=" | "**=" | "/=" | "%=";

export type UnaryOperator = "!" | "-";

export interface BinaryExpressionNode extends NodeBase {
    type: "BinaryExpression";
    operator: BinaryOperator;
    left: ExpressionNode;
    right: ExpressionNode;
}

export interface NamedArgumentNode extends NodeBase {
    type: "NamedArgument";
    name: string;
    value: ExpressionNode;
}

export interface CallExpressionNode extends NodeBase {
    type: "CallExpression";
    object: ExpressionNode;
    arguments: (ExpressionNode | NamedArgumentNode)[];
}

export interface IndexerAccessNode extends NodeBase {
    type: "IndexerAccess";
    object: ExpressionNode;
    index: ExpressionNode;
}

export interface SliceAccessNode extends NodeBase {
    type: "SliceAccess";
    object: ExpressionNode;
    start: ExpressionNode | null;
    end: ExpressionNode | null;
    step: ExpressionNode | null;
}

export interface UnaryExpressionNode extends NodeBase {
    type: "UnaryExpression";
    operator: UnaryOperator;
    argument: ExpressionNode;
}

export interface MemberExpressionNode extends NodeBase {
    type: "MemberExpression";
    object: ExpressionNode;
    property: IdentifierExpressionNode;
}

export interface ListExpressionNode extends NodeBase {
    type: "ListExpression";
    elements: ExpressionNode[];
}

export interface DictEntryNode {
    key: ExpressionNode;
    value: ExpressionNode;
}

export interface DictExpressionNode extends NodeBase {
    type: "DictExpression";
    entries: DictEntryNode[];
}

export interface TupleExpressionNode extends NodeBase {
    type: "TupleExpression";
    elements: ExpressionNode[];
}

export interface EmptyExpressionNode extends NodeBase {
    type: "EmptyExpression";
}

export interface ErrorExpressionNode extends NodeBase {
    type: "ErrorToken";
    value: string;
}