"""
作成結果のカードに出す2本の目盛り(繰り上がり・繰り下がりの回数/総桁数)の、両端と境目を決める。

目盛りの左端と右端は「その条件で出うる最小〜最大」。途中の2つの印は、範囲を3等分した境目で、
繰り上がりの方は作問条件の「少・中・多」の境目と同じになる。
目盛りはどれも (最小, 1つ目の境目, 2つ目の境目, 最大) の4つの数で表す。

総桁数(問題に出てくる数字の個数)の範囲は、桁数と口数から計算できる。
繰り上がりの範囲は計算では出せず、試しに問題を作って測る(1つの条件に1秒ほど。
problem_generator.get_carry_scale()を参照)。開くたびに測ると時間がかかり、
測るたびに少しずつ値も変わるので、結果をファイルに覚えておく。作問で「少・中・多」を
指定したときも同じ値を使うので、「多」で作った問題は、いつも目盛りの「多」の側に来る。

このファイルは画面表示に依存しない。
"""

import os
import json

import condition_rows
import problem_generator


BASE_DIR=os.path.dirname(os.path.abspath(__file__))
SCALES_PATH=os.path.join(BASE_DIR,"carry_scales.json")

#作問の方法や数え方を変えて、前に測った値が使えなくなったら、この番号を上げる(古い値は捨てる)
FORMAT_VERSION=3   #2: 口数が桁数の種類より少ないとき、同じ桁数を重ねない(12月22日)
                   #3: マイナス算の繰り上がりを、補数の形の玉の動きで数える(12月22日)

#覚えておく条件の数。超えたら古いものから捨てる
MAX_SAVED_SCALES=300


#==============================
# 総桁数の目盛り
#==============================

def _fill_lengths(lengths,fixed,unit_count,most):
    """fixed(必ず使う桁数)に、lengthsの前の方から詰めて足し、全部でunit_count個にしたときの合計。
    同じ桁数を使えるのはmost個まで。"""
    total=sum(fixed)
    left=unit_count-len(fixed)
    for length in lengths:
        count=min(left,most-fixed.count(length))
        total+=length*count
        left-=count
    return total


def digit_span(config):
    """この条件の1問に出てくる数字の個数(各項の桁数の合計)の、最小と最大。

    problem_generator.assign_term_lengths()の桁数の割り当て方に合わせる:
      ・範囲の全部の桁数(または最小と最大の桁数)を、必ず1回は使う
      ・全部の桁数を含める設定で口数が足りないときは、最小と最大のほかも、同じ桁数は1回まで
      ・隣り合う項は同じ桁数にしない。つまり同じ桁数は、多くて口数の半分(切り上げ)まで
      ・ただし2種類しかないときは、両隣がその2種類でふさがると同じ桁数が続くことがあり、
        いちばん偏ると「2・3・3・…・2口」の続きの間に、もう一方が1口ずつ入る"""
    unit_count=config["UNIT"]
    shortest=min(config["MIN"],config["MAX"])
    longest=max(config["MIN"],config["MAX"])
    if shortest==longest:
        return unit_count*shortest,unit_count*shortest

    lengths=list(range(shortest,longest+1))
    covers_all=config.get("DIGIT_COVERAGE","all")=="all"
    uses_all=covers_all and unit_count>=len(lengths)
    fixed=lengths if uses_all else [shortest,longest]
    if covers_all and not uses_all:
        most=1
    elif len(lengths)==2:
        most=unit_count-max(1,(unit_count+2)//4)
    else:
        most=(unit_count+1)//2
    return (_fill_lengths(lengths,fixed,unit_count,most),
            _fill_lengths(lengths[::-1],fixed,unit_count,most))


def digit_scale(config):
    """総桁数の目盛り。条件がそろっていない古い記録ならNone。"""
    try:
        lowest,highest=digit_span(config)
    except (KeyError,TypeError):
        return None
    third=(highest-lowest)/3
    return [lowest,lowest+third,highest-third,highest]   #印の位置に使うだけなので、丸めない


#==============================
# 繰り上がり・繰り下がりの目盛り
#==============================

def _carry_settings(config):
    """測るための設定。作れない条件(いまの作問では認めていない古い記録など)ならNone。"""
    try:
        if problem_generator.check_config(config)[0]:
            return None
        return problem_generator.normalize_config(config)
    except (KeyError,TypeError):
        return None


def is_carry_scale_known(config):
    """測らなくても、覚えている値だけで答えられるか"""
    settings=_carry_settings(config)
    return settings is None or problem_generator.carry_scale_key(settings) in problem_generator._carry_scale_cache


def carry_scale(config):
    """繰り上がり・繰り下がりの目盛り。覚えていなければ測る。目盛りを出せない条件ならNone。"""
    settings=_carry_settings(config)
    if settings is None:
        return None
    scale=problem_generator.get_carry_scale(settings)
    return None if scale is None else list(scale)


def save_known_scales():
    """覚えている値をファイルに書く(前に書いたときから増えていなければ何もしない)。"""
    global _saved_count
    cache=problem_generator._carry_scale_cache
    if len(cache)==_saved_count:
        return
    for key in list(cache)[:-MAX_SAVED_SCALES]:
        del cache[key]
    saved=[{"condition":dict(key),"scale":scale} for key,scale in cache.items() if scale is not None]
    temp_path=SCALES_PATH+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        json.dump({"format_version":FORMAT_VERSION,"scales":saved},f,ensure_ascii=False)
    os.replace(temp_path,SCALES_PATH)
    _saved_count=len(cache)


def _load_saved_scales():
    """ファイルの値を覚え直す。なければ(壊れていれば)何もしない。必要になったときに測り直す。"""
    try:
        with open(SCALES_PATH,"r",encoding="utf-8") as f:
            data=json.load(f)
        if data["format_version"]!=FORMAT_VERSION:
            return
        for entry in data["scales"]:
            key=tuple(sorted(entry["condition"].items()))
            lowest,low_edge,high_edge,highest=entry["scale"]
            problem_generator._carry_scale_cache[key]=(lowest,low_edge,high_edge,highest)
    except (OSError,ValueError,KeyError,TypeError,AttributeError):
        pass


_load_saved_scales()
_saved_count=len(problem_generator._carry_scale_cache)
