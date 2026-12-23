# Dynamic breakpoints fixture: a breakpoint added while this runs must not slow the rest down.
proc fib {n} {
    if {$n < 2} { return $n }
    return [expr {[fib [expr {$n - 1}]] + [fib [expr {$n - 2}]]}]
}
proc rare {} {
    set a 1
    return $a
}
puts ready
for {set k 0} {$k < 160} {incr k} { after 25 }
rare
set t0 [clock milliseconds]
set f [fib 20]
puts "fib=$f ms=[expr {[clock milliseconds] - $t0}]"
