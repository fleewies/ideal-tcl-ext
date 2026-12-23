# Debugger fixture: line numbers are used by the tests, keep them stable.
proc fib {n} {
    if {$n < 2} { return $n }
    return [expr {[fib [expr {$n - 1}]] + [fib [expr {$n - 2}]]}]
}
proc first {} {
    set a 1
    return $a
}
proc neverCalled {} {
    return 0
}
first
set t0 [clock milliseconds]
set f [fib 20]
puts "fib=$f ms=[expr {[clock milliseconds] - $t0}]"
