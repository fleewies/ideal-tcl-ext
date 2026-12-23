# Hot reload fixture: the test rewrites copies of this file; keep stable.
set ::loaded [expr {[info exists ::loaded] ? $::loaded + 1 : 1}]
puts "toplevel-ran"
proc greet {i} {
    set m "v1"
    return "$m-$i"
}
proc untouched {} {
    return same
}
oo::class create Greeter {
    method hello {i} {
        return "oo-v1-$i"
    }
}
set g [Greeter new]
set i 0
while {$i < 400} {
    puts "hot [greet $i] [$g hello $i] [untouched]"
    after 25
    incr i
}
