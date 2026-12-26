# Coverage fixture: its output must be the same with and without coverage (src/test/unit/coverage.test.ts).
package require Itcl
itcl::class S {
    public variable a 1 {
        lappend ::log cfg$a
    }
    protected common c 0
    public method decl {x}
    public method inl {x} {
        incr c $x
        return $c
    }
    proc st {} {
        return st
    }
    private {
        method priv {} {
            return priv
        }
    }
    public {
        method pub {} {
            return [priv]
        }
    }
    constructor {args} {
        eval configure $args
    } 
    destructor {
        lappend ::log del
    }
}
itcl::body S::decl {x} {
    return "decl $x"
}
S s -a 5
puts [list [s decl 3] [s inl 4] [s pub] [S::st]]
itcl::delete object s
puts $log
proc class {name body} { puts "myclass <$body>" }
class foo {
    x y
}
