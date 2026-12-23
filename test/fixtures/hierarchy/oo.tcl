oo::class create Animal {
    method speak {} {
        return [my sound]
    }
    method sound {} {
        return "..."
    }
}

oo::class create Walker {
    method walk {} {
        return walking
    }
}

oo::class create Dog {
    superclass Animal
    mixin Walker
    constructor {} {
        my speak
    }
    method sound {} {
        return woof
    }
    method fetch {} {
        $this walk
        [self] speak
        next
    }
}

oo::class create Puppy {
    superclass Dog
}

oo::define Puppy method sound {} {
    return yip
}
