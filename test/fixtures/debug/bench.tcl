# Debugger overhead workload (scripts/bench-debugger.tcl). Line 16 is in a proc, line 31 is top-level.
proc fib {n} {
    if {$n < 2} { return $n }
    return [expr {[fib [expr {$n - 1}]] + [fib [expr {$n - 2}]]}]
}
proc wordStats {text} {
    set counts [dict create]
    foreach w [split $text] {
        if {$w eq ""} continue
        dict incr counts [string tolower $w]
    }
    return [dict size $counts]
}
proc checkpoint {i} {
    # A rarely reached line, used as the breakpoint target.
    return $i
}
set text [string repeat "The quick brown Fox jumps over the lazy dog " 200]
set total 0
for {set i 0} {$i < 50000} {incr i} {
    incr total [expr {$i % 7}]
}
set f [fib 18]
for {set k 0} {$k < 20} {incr k} {
    set n [wordStats $text]
}
# Tcl library code (clock is written in Tcl).
for {set k 0} {$k < 300} {incr k} {
    set s [clock format [expr {$k * 86400}] -format {%Y-%m-%d %H:%M} -gmt 1]
}
checkpoint 1
puts "total=$total fib=$f words=$n last=$s"
