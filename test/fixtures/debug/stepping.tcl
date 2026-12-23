# Debugger fixture: line numbers are used by the tests, keep them stable.
lappend auto_path [file join [file dirname [file dirname [file normalize [info script]]]] lib-outside]
package require vendorlib
proc add {a b} {
    set s [expr {$a + $b}]
    return $s
}
oo::class create Mix {
    method greet {} {
        set g hello
        return $g
    }
}
oo::class create Obj {
    method calc {x} {
        set y [add $x 1]
        set z [my greet]
        return "$y $z"
    }
}
proc viaUplevel {} {
    uplevel 1 {set u 5}
    return ok
}
set o [Obj new]
oo::objdefine $o mixin Mix
set r [$o calc 1]
set c [::vendorlib::checksum ab]
set v [viaUplevel]
set e [catch {::vendorlib::fail x} msg]
interp create kid
set k [kid eval {expr {6*7}}]
lmap q {1 2} {add $q $q}
puts "$r $c $v $e $k $u"
