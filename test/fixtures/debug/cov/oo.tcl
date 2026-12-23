# Coverage fixture: TclOO. Line numbers are used by src/test/unit/coverage.test.ts, keep them stable.
oo::class create Base {
    constructor {x} {
        set ::cx $x
    }
    method used {} {
        return 1
    }
    method unused {} {
        return 2
    }
    destructor {
        set ::destroyed 1
    }
}
oo::define Base method later {} {
    return 3
}
set o [Base new 5]
$o used
$o later
$o destroy
puts "cx=$::cx destroyed=$::destroyed"
