# Dynamic breakpoints in TclOO methods (and itcl when available); line numbers are used by the tests.
oo::class create Worker {
    method step {i} {
        set sq [expr {$i * $i}]
        return $sq
    }
}
set w [Worker new]
set hasItcl [expr {![catch {package require Itcl}]}]
if {$hasItcl} {
    itcl::class Counter {
        public method bump {i} {
            set r [expr {$i + 1}]
            return $r
        }
    }
    set cn [Counter #auto]
}
set i 0
while {$i < 400} {
    $w step $i
    if {$hasItcl} { $cn bump $i }
    puts "oo $i"
    after 25
    incr i
}
