# Coverage fixture: control structures. Line numbers are used by src/test/unit/coverage.test.ts, keep them stable.
set n 0
proc f {x} {
    if {$x == 1} {
        return one
    } elseif {$x == 2} {
        return two
    } else {
        return other
    }
}
f 1
f 3
while {$n < 2} {
    incr n
}
for {set i 0} {$i < 2} {incr i} {
    incr n
}
foreach v {a b} {
    append s $v
}
set l [lmap v {1 2} {
    expr {$v * 2}
}]
catch {
    set c 1
}
try {
    error boom
} on error {msg} {
    set m caught
} finally {
    set fin 1
}
try {
    set ok 1
} trap {NOPE} {} {
    set never 1
}
switch -- b {
    a {
        set sa 1
    }
    b {
        set sb 1
    }
}
switch b a {
    set ua 1
} b {
    set ub 1
}
namespace eval ns {
    set inns 1
}
set d {k 1}
dict for {k v} $d {
    set dk $k
}
set dm [dict map {k v} $d {
    set v
}]
dict with d {
    set dw $k
}
time {
    set t 1
} 1
set long [list a \
    b \
    c]
# a comment

set last 1
puts "n=$n s=$s l=$l m=$m fin=$fin sb=$sb ub=$ub dk=$dk dm=$dm dw=$dw t=$t"
