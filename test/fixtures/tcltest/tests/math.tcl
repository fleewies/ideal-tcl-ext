# Matches the default include glob **/tests/*.tcl
package require tcltest 2.5
namespace import ::tcltest::*

test math-1.1 {addition} -body { expr {1 + 1} } -result 2
test math-1.2 {division by zero} -body { expr {1 / 0} } -returnCodes error -result {divide by zero}

cleanupTests
