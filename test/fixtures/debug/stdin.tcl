# Debugger fixture: line numbers are used by the tests, keep them stable.
puts -nonewline "Name? "
flush stdout
gets stdin name
set n 0
while {[gets stdin line] >= 0 && $line ne "end"} {
    incr n
}
puts "Hello $name, $n lines"
