# Class definitions run by eval, uplevel, or helpers that build the command.
eval {
    oo::class create ByEval {
        method m {} {
            set x 1     ;# BP eval
        }
    }
}
proc run {script} { uplevel 1 $script }
run {
    oo::class create ByUplevel {
        method m {} {
            set x 2     ;# BP uplevel
        }
    }
}
proc class {name body} { uplevel 1 [list oo::class create $name $body] }
class ByHelper {
    method m {} {
        set x 3         ;# BP helper
    }
}
oo::class create ByMethodHelper {}
proc defMethod {cls name params body} {
    oo::define $cls method $name $params $body
}
defMethod ByMethodHelper m {} {
    set x 4             ;# BP methodhelper
}
# A definition command added to oo::define.
proc ::oo::define::public {name params body} {
    uplevel 1 [list method $name $params $body]
}
oo::class create ByKeyword {
    public m {} {
        set x 5         ;# BP keyword
    }
}
# The body is changed before the method is defined.
oo::class create ByString {}
oo::define ByString method m {} [string map {@N@ 6} {
    set x @N@           ;# BP stringmap
}]
oo::class create Meta {
    superclass oo::class
}
Meta create ByMeta {
    method m {} {
        set x 7         ;# BP metaclass
    }
}
if {1} {
    oo::class create InIf {
        method m {} {
            set x 8     ;# BP if
        }
    }
}
foreach c {ByEval ByUplevel ByHelper ByMethodHelper ByKeyword ByString ByMeta InIf} {
    [$c new] m
}
puts done
