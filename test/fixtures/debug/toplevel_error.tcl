# Debugger fixture: line numbers are used by the tests, keep them stable.
set count 4
catch {expr {$count / 0}}
proc handler {} {
    set where handler
    no_such_command $where
}
after 0 handler
after 100 {set ::done 1}
vwait ::done
puts "after event"
set count [expr {$count / 0}]
