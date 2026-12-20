import * as ts from 'typescript/ast'

/** 只剥离括号和类型标注，保留调用、属性访问等需要求值的表达式。 */
export function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isTypeAssertion(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isExpressionWithTypeArguments(expression)
  ) {
    expression = expression.expression
  }
  return expression
}
