# Sourced into a child interpreter by dyn2_child.tcl; line numbers are used by the tests.
proc ctick {i} {
    set sq [expr {$i * $i}]
    return $sq
}
for {set i 0} {$i < 400} {incr i} {
    ctick $i
    puts "child $i"
    after 25
}
