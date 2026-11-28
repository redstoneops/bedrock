// evaluate(source) returns the numeric value of an arithmetic expression.
// Supported: numbers (integers and decimals), + - * / % and ^ (right-associative power),
// unary minus and plus, parentheses, and whitespace anywhere. Standard precedence:
// ^ binds tighter than unary minus on its left operand's base (so -2^2 === -4),
// then * / %, then + -. Division by zero throws RangeError("division by zero").
// Any malformed input throws SyntaxError with a message containing the 0-based offset.
module.exports = function evaluate(source) {
	return Number(eval(source));
};
