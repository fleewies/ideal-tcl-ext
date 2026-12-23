# Coverage fixture (see src/test/unit/coverage.test.ts): `unused` and the default branch of the switch never run.
set total 0
proc used {x} {
    if {$x > 1} {
        return big
    } else {
        return small
    }
}
proc unused {x} {
    set y $x
    return $y
}
foreach i {1 2} {
    incr total [string length [used $i]]
}
switch -- $total {
    8 {
        puts eight
    }
    default {
        puts other
    }
}
if {[catch {error boom} msg]} {
    puts caught
}
namespace eval ns {
    proc inner {} {
        return 1
    }
    inner
}
puts "total=$total"
